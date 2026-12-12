import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { VirtualWorkspace, clip, resolveInsideRoot, toPosix } from "./edit-harness.mjs";

const text = (value, limit = 120000) => clip(String(value ?? ""), limit);

export const TOOL_SPECS = [
  {
    type: "function",
    name: "read_file",
    description: "Read a UTF-8 text file inside the workspace.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_dir",
    description: "List a directory inside the workspace as a shallow tree.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "search",
    description: "Search text files inside the workspace with a regular expression.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        glob: { type: "string" },
        caseSensitive: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "replace_in_file",
    description: "Replace exact text in a file. find must be copied verbatim from the file and must match once unless all=true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
        all: { type: "boolean" },
      },
      required: ["path", "find", "replace"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "write_file",
    description: "Create a file or replace its full contents.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "run_command",
    description: "Run a shell command inside the workspace and return exit code, stdout and stderr.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeout_ms: { type: "number" },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
];

export function buildDeveloperInstructions(root, { allowCommand = true, maxRewriteLines = 300 } = {}) {
  return `你在一台本地电脑的工作目录 ${root} 内工作。
你可以使用这些工具：
- read_file / list_dir / search：查看文件；
- replace_in_file：小范围精确替换，find 必须从文件里逐字复制，默认只能匹配一次；
- write_file：新建文件或整份覆盖；
${allowCommand ? "- run_command：在工作目录内运行测试或命令；\n" : ""}所有路径都相对工作目录，不能访问目录外。
已有文件超过 ${maxRewriteLines} 行时，write_file 会被拒绝，必须用 replace_in_file 做定点替换。
修改前先读文件；只改完成任务必需的内容；不要声称改过而没有实际调用工具。
改完后用简短中文说明改了什么。`;
}

export class ToolHost {
  constructor(root, {
    allowCommand = true,
    maxReadBytes = 256 * 1024,
    maxRewriteLines = 300,
    sandboxCommands = process.platform === "darwin",
  } = {}) {
    this.root = realpathSync(root);
    this.allowCommand = allowCommand;
    this.maxRewriteLines = maxRewriteLines;
    this.sandboxCommands = sandboxCommands;
    this.workspace = new VirtualWorkspace(this.root, { maxReadBytes });
    this.specs = allowCommand ? TOOL_SPECS : TOOL_SPECS.filter(spec => spec.name !== "run_command");
  }

  abs(path) {
    return resolveInsideRoot(this.root, path ?? ".");
  }

  async execute(name, args = {}) {
    try {
      if (name === "read_file") {
        const { rel, text: content } = this.workspace.readText(args.path);
        return { contentItems: [{ type: "inputText", text: `--- ${rel} ---\n${content}` }], success: true };
      }
      if (name === "list_dir") {
        const depth = Math.min(4, Math.max(1, Number(args.depth) || 2));
        const tree = this.workspace.tree(args.path ?? ".", depth);
        return { contentItems: [{ type: "inputText", text: tree }], success: true };
      }
      if (name === "search") {
        const results = this.workspace.search(args.pattern, {
          glob: args.glob,
          caseSensitive: args.caseSensitive === true,
          maxResults: 100,
        });
        return {
          contentItems: [{ type: "inputText", text: results.length ? results.join("\n") : "(no matches)" }],
          success: true,
        };
      }
      if (name === "replace_in_file") {
        const result = this.workspace.patch(args.path, [{
          find: args.find,
          replace: args.replace,
          all: args.all === true,
        }]);
        this.workspace.commit();
        return { contentItems: [{ type: "inputText", text: `patched ${result.rel}` }], success: true };
      }
      if (name === "write_file") {
        const abs = this.workspace.abs(args.path);
        if (existsSync(abs) && statSync(abs).isFile()) {
          const lines = readFileSync(abs, "utf8").split("\n").length;
          if (lines > this.maxRewriteLines) {
            throw new Error(
              `existing file has ${lines} lines (limit ${this.maxRewriteLines}); use replace_in_file for targeted edits`,
            );
          }
        }
        const rel = this.workspace.write(args.path, args.content ?? "");
        this.workspace.commit();
        return { contentItems: [{ type: "inputText", text: `wrote ${rel}` }], success: true };
      }
      if (name === "run_command") {
        if (!this.allowCommand) throw new Error("run_command is disabled");
        if (typeof args.command !== "string" || !args.command.trim()) throw new Error("command is empty");
        const cwd = this.abs(args.cwd ?? ".");
        const timeout = Math.min(300000, Math.max(1000, Number(args.timeout_ms) || 120000));
        const output = await runShell(args.command, cwd, timeout, {
          root: this.root,
          sandbox: this.sandboxCommands,
        });
        return {
          contentItems: [{ type: "inputText", text: text(output) }],
          success: true,
        };
      }
      throw new Error(`unknown tool: ${name}`);
    } catch (error) {
      return { errorMessage: String(error?.message ?? error), success: false };
    }
  }
}

function sandboxProfile(root) {
  const quoted = JSON.stringify(root);
  return `(version 1)
    (deny default)
    (allow process*)
    (allow sysctl-read)
    (allow file-read*)
    (deny file-read* (subpath "/Users") (subpath "/Volumes"))
    (allow file-read* (subpath ${quoted}))
    (deny file-write*)
    (allow file-write* (subpath ${quoted}))
    (allow network*)
    (allow mach-lookup)
    (allow ipc-posix*)
    (allow signal)`;
}

function runShell(command, cwd, timeout, {
  root,
  sandbox = process.platform === "darwin",
} = {}) {
  return new Promise(resolve => {
    const tempDir = root ? `${root}/.orbit-work/tmp` : undefined;
    if (tempDir) mkdirSync(tempDir, { recursive: true });
    const args = sandbox
      ? ["-p", sandboxProfile(root), "/bin/zsh", "-lc", command]
      : ["-lc", command];
    const child = spawn(sandbox ? "/usr/bin/sandbox-exec" : "/bin/zsh", args, {
      cwd,
      env: {
        ...process.env,
        NO_COLOR: "1",
        CI: "1",
        ...(root ? { HOME: root } : {}),
        ...(tempDir ? { TMPDIR: tempDir } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, timeout);
    child.stdout.on("data", chunk => {
      if (stdout.length < 200000) stdout += chunk.toString();
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 200000) stderr += chunk.toString();
    });
    child.on("error", error => {
      clearTimeout(timer);
      resolve(`error: ${error.message}`);
    });
    child.on("close", code => {
      clearTimeout(timer);
      const header = `exit=${code}${timedOut ? " (timed out)" : ""} cwd=${toPosix(cwd)}`;
      resolve(`${header}\n--- stdout ---\n${clip(stdout, 100000)}\n--- stderr ---\n${clip(stderr, 100000)}`);
    });
  });
}
