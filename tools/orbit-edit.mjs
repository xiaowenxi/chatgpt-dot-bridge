#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readLocalCodexAuth } from "../lib/auth.mjs";
import { DEFAULT_ORBIT_EFFORT, DEFAULT_ORBIT_MODEL, OrbitClient } from "../lib/orbit-client.mjs";
import {
  VirtualWorkspace, clip, parseModelActions, resolveInsideRoot, runActions, toPosix,
} from "../lib/edit-harness.mjs";

const usage = `Usage:
  node tools/orbit-edit.mjs --root DIR (--task TEXT | --task-file FILE) [options]

Options:
  --file PATH          Include this file in the first prompt (repeatable).
  --model MODEL        Orbit model (default: ${DEFAULT_ORBIT_MODEL}).
  --effort LEVEL       Reasoning effort (default: ${DEFAULT_ORBIT_EFFORT}).
  --max-rounds N       Maximum model/harness rounds (default: 8).
  --apply              Write changes. Without it, only print a diff.
  --print-prompt       Print the first prompt and exit; no network call.
  --help               Show this help.

The model never receives file-system tools. It returns JSON actions; this
process executes them locally. All model traffic is plain text over Orbit, so
the Codex model quota is not used.`;

const ACTION_HELP = `每次回复必须是一个 JSON 对象，不能有 JSON 以外的文字。
可用动作：
{"action":"list","path":".","depth":2}
{"action":"read","paths":["src/a.mjs"]}
{"action":"search","pattern":"foo","glob":"**/*.mjs","caseSensitive":false}
{"action":"patch","edits":[{"path":"src/a.mjs","find":"原文逐字复制","replace":"新文","all":false}]}
{"action":"write","path":"new.txt","content":"完整内容"}
{"action":"delete","path":"old.txt"}
{"action":"done","summary":"做了什么"}
也可以一次给多个动作：{"actions":[...]}。
规则：
1. 修改前先 read 相关文件；find 必须从文件内容逐字复制，默认必须只匹配一次。
2. 只改完成任务必需的内容，不重构无关代码，不格式化整份文件。
3. 不要输出解释、Markdown 代码围栏或 diff；harness 会自己生成 diff。
4. 信息不足时先用 list/read/search 查，不要猜文件内容。
5. 改完后返回 {"action":"done","summary":"..."}。`;

function fail(message, code = 2) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function parseInput() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: process.cwd() },
      task: { type: "string" },
      "task-file": { type: "string" },
      file: { type: "string", multiple: true, default: [] },
      model: { type: "string", default: DEFAULT_ORBIT_MODEL },
      effort: { type: "string", default: DEFAULT_ORBIT_EFFORT },
      "max-rounds": { type: "string", default: "8" },
      apply: { type: "boolean", default: false },
      "print-prompt": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return null;
  if ((values.task === undefined) === (values["task-file"] === undefined)) {
    fail("provide exactly one of --task or --task-file");
  }
  const task = values.task ?? readFileSync(values["task-file"], "utf8");
  if (!task.trim()) fail("task is empty");
  const maxRounds = Number.parseInt(values["max-rounds"], 10);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 30) {
    fail("--max-rounds must be an integer between 1 and 30");
  }
  return {
    root: resolve(values.root),
    task,
    files: values.file,
    model: values.model,
    effort: values.effort,
    maxRounds,
    apply: values.apply,
    printPrompt: values["print-prompt"],
  };
}

function buildInitialPrompt(workspace, task, files) {
  const chunks = [];
  for (const rel of files) {
    const { rel: shown, text } = workspace.readText(rel);
    chunks.push(`--- ${shown} ---\n${text}`);
  }
  const included = chunks.length
    ? chunks.join("\n\n")
    : "（没有预先指定文件，先用 list/read/search 查看。）";
  return `你是本地代码编辑代理。你只能通过 JSON 动作操作一个受控的本地工作目录；
真正的读写由 harness 执行。工作目录：${workspace.root}

${ACTION_HELP}

任务：
${task}

工作目录清单（最多两层）：
${workspace.tree(".", 2)}

初始文件：
${included}`;
}

function summarize(actions) {
  return actions.map(action => action.action).join("+");
}

let exitCode = 1;
let client;
try {
  const input = parseInput();
  if (!input) {
    process.stdout.write(`${usage}\n`);
    process.exitCode = 0;
  } else {
    const rootStat = statSync(input.root);
    if (!rootStat.isDirectory()) fail(`root is not a directory: ${input.root}`);
    if (input.apply && (input.root === "/" || input.root === homedir())) {
      fail("refusing --apply at / or the home directory");
    }
    const workspace = new VirtualWorkspace(input.root);
    for (const rel of input.files) {
      const abs = resolveInsideRoot(input.root, rel);
      if (!statSync(abs).isFile()) fail(`--file is not a regular file: ${rel}`);
      if (statSync(abs).size > workspace.maxReadBytes) {
        process.stderr.write(`orbit-edit: warning: ${rel} is larger than ${workspace.maxReadBytes} bytes and will be clipped\n`);
      }
    }
    let prompt = buildInitialPrompt(workspace, input.task, input.files);
    if (input.printPrompt) {
      process.stdout.write(`${prompt}\n`);
      process.exitCode = 0;
    } else {
      const auth = readLocalCodexAuth();
      if (!auth?.accessToken) throw new Error("no local Codex login");
      client = new OrbitClient(
        { accessToken: auth.accessToken, accountId: auth.accountId },
        { effort: input.effort },
      );
      const started = performance.now();
      let done = false;
      let summary = "";
      for (let round = 1; round <= input.maxRounds; round++) {
        const turnStart = performance.now();
        const { text } = await client.chat({ model: input.model, prompt });
        const turnSeconds = ((performance.now() - turnStart) / 1000).toFixed(1);
        let actions;
        try {
          actions = parseModelActions(text);
        } catch (error) {
          process.stderr.write(`orbit-edit: round ${round}: invalid reply (${error.message}), asking again (${turnSeconds}s)\n`);
          prompt = `你的上一条回复不是合法的 JSON 动作：${error.message}
原始回复（截断）：
${clip(text, 2000)}

请只输出 JSON 动作。`;
          continue;
        }
        const result = runActions(workspace, actions);
        process.stderr.write(`orbit-edit: round ${round}: ${summarize(actions)} (${turnSeconds}s)${result.done ? " done" : ""}\n`);
        if (result.done) {
          done = true;
          summary = result.summary;
          break;
        }
        prompt = `[harness result]
${result.text}

继续。只输出 JSON 动作；完成后用 {"action":"done","summary":"..."}。`;
      }
      if (!done) throw new Error(`model did not finish within ${input.maxRounds} rounds`);
      const changes = workspace.changes();
      const elapsed = ((performance.now() - started) / 1000).toFixed(1);
      if (changes.length === 0) {
        process.stderr.write(`orbit-edit: no file changes; ${summary || "model reported done"} (${elapsed}s)\n`);
      } else {
        process.stdout.write(`${workspace.diff()}\n`);
        if (input.apply) {
          const { backupDir } = workspace.commit();
          process.stderr.write(`orbit-edit: applied ${changes.length} file(s) in ${elapsed}s; backup: ${backupDir}\n`);
        } else {
          process.stderr.write(`orbit-edit: dry-run, ${changes.length} file(s) would change in ${elapsed}s; re-run with --apply to write (${summary})\n`);
        }
      }
      process.exitCode = 0;
    }
  }
} catch (error) {
  exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
  process.stderr.write(`orbit-edit: error: ${error?.message ?? error}\n`);
  if (error?.message?.includes("provide exactly one") || error?.message?.includes("--max-rounds")) {
    process.stderr.write(`${usage}\n`);
  }
  process.exitCode = exitCode;
} finally {
  await client?.close();
}

process.exit(process.exitCode ?? 0);
