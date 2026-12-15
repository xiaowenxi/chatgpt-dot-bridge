#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import { readLocalCodexAuth } from "../lib/auth.mjs";
import {
  DEFAULT_ORBIT_EFFORT, DEFAULT_ORBIT_MODEL, ORBIT_WS_URL, buildOrbitHeaders,
} from "../lib/orbit-client.mjs";
import { orbitSocketOptions } from "../lib/orbit-proxy.mjs";
import { ToolHost, buildDeveloperInstructions } from "../lib/tool-host.mjs";

const usage = `Usage:
  node tools/orbit-codex-exec.mjs --root DIR (--task TEXT | --serve) [options]

Starts a local app-server proxy that talks to Orbit and runs Codex tools locally.
With --task it also launches:
  codex exec --remote ws://127.0.0.1:PORT --model MODEL ...

Options:
  --root DIR        Workspace root (default: current directory).
  --port N          Local proxy port (default: 14329).
  --model MODEL     Orbit model (default: ${DEFAULT_ORBIT_MODEL}).
  --effort LEVEL    Reasoning effort (default: ${DEFAULT_ORBIT_EFFORT}).
  --no-command      Do not expose run_command; file tools only.
  --max-rewrite-lines N
                    Refuse write_file on an existing file longer than N lines (default: 300).
  --serve           Only run the proxy; print the URL and wait.
  --task TEXT       Run codex exec against the proxy with this prompt.
  --codex PATH      codex binary (default: codex).
  --verbose         Log JSON-RPC methods and tool calls to stderr.
  --help            Show this help.`;

const { values } = parseArgs({
  options: {
    root: { type: "string", default: process.cwd() },
    port: { type: "string", default: "14329" },
    model: { type: "string", default: DEFAULT_ORBIT_MODEL },
    effort: { type: "string", default: DEFAULT_ORBIT_EFFORT },
    "no-command": { type: "boolean", default: false },
    "max-rewrite-lines": { type: "string", default: "300" },
    serve: { type: "boolean", default: false },
    task: { type: "string" },
    codex: { type: "string", default: "codex" },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}
if ((values.task === undefined) === !values.serve) {
  process.stderr.write("orbit-codex-exec: provide exactly one of --task or --serve\n");
  process.exit(2);
}

const root = realpathSync(resolve(values.root));
if (!statSync(root).isDirectory()) {
  process.stderr.write(`orbit-codex-exec: root is not a directory: ${root}\n`);
  process.exit(2);
}
const port = Number.parseInt(values.port, 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("orbit-codex-exec: invalid port\n");
  process.exit(2);
}
const maxRewriteLines = Number.parseInt(values["max-rewrite-lines"], 10);
if (!Number.isInteger(maxRewriteLines) || maxRewriteLines < 1) {
  process.stderr.write("orbit-codex-exec: invalid --max-rewrite-lines\n");
  process.exit(2);
}
const auth = readLocalCodexAuth();
if (!auth?.accessToken) {
  process.stderr.write("orbit-codex-exec: no local Codex login\n");
  process.exit(1);
}

const verbose = values.verbose;
const log = line => process.stderr.write(`orbit-codex-exec: ${line}\n`);

function mergeThreadStart(params, host) {
  const config = { ...(params?.config ?? {}) };
  delete config.model;
  delete config.model_provider;
  delete config.model_providers;
  config.model_reasoning_effort = values.effort;
  config.responsesapi_client_metadata = {
    ...(config.responsesapi_client_metadata ?? {}),
    aeon_kind: "orbit",
  };
  const developerInstructions = [
    params?.developerInstructions,
    buildDeveloperInstructions(root, {
      allowCommand: !values["no-command"],
      maxRewriteLines,
    }),
  ].filter(Boolean).join("\n\n");
  const next = {
    ...params,
    model: params?.model || values.model,
    cwd: root,
    ephemeral: false,
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandbox: "danger-full-access",
    mode: "durable",
    threadStartKind: "aeon",
    serviceName: "orbit_cca_desktop",
    runtime_workspace_roots: [root],
    config,
    dynamicTools: host.specs,
    developerInstructions,
  };
  delete next.model_provider;
  delete next.history_mode;
  return next;
}

function turnStartToAddUserMessage(params, model, effort) {
  const threadId = params?.threadId ?? params?.thread_id;
  if (!threadId) throw new Error("turn/start has no threadId");
  const input = Array.isArray(params?.input)
    ? params.input
      .filter(item => item?.type === "text" && typeof item.text === "string")
      .map(item => ({ type: "text", text: item.text }))
    : [];
  if (input.length === 0) throw new Error("turn/start has no text input");
  return {
    threadId,
    clientUserMessageId: randomUUID(),
    messageThreadId: randomUUID(),
    model: params.model || model,
    effort: params.effort || effort,
    summary: "auto",
    input,
  };
}

function startProxy() {
  const server = new WebSocketServer({ host: "127.0.0.1", port });
  server.on("connection", client => {
    const host = new ToolHost(root, {
      allowCommand: !values["no-command"],
      maxRewriteLines,
    });
    const upstream = new WebSocket(ORBIT_WS_URL, orbitSocketOptions(ORBIT_WS_URL, buildOrbitHeaders(auth)));
    const queue = [];
    let upstreamOpen = false;
    let closed = false;

    const sendUpstream = payload => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(payload));
      else queue.push(payload);
    };

    upstream.on("open", () => {
      upstreamOpen = true;
      while (queue.length) upstream.send(JSON.stringify(queue.shift()));
    });
    upstream.on("unexpected-response", (_request, response) => {
      log(`upstream HTTP ${response.statusCode}`);
      client.close();
    });
    upstream.on("error", error => {
      log(`upstream error: ${error.message}`);
      client.close();
    });
    upstream.on("close", () => {
      if (!closed) client.close();
    });
    upstream.on("message", raw => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "item/tool/call") {
        const params = msg.params ?? {};
        if (verbose) log(`tool ${params.tool} args=${JSON.stringify(params.arguments ?? {}).slice(0, 500)}`);
        host.execute(params.tool, params.arguments ?? {}).then(result => {
          if (verbose) log(`tool ${params.tool} -> ${result.success ? "ok" : "error"}`);
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(JSON.stringify({ id: msg.id, result }));
          }
        }).catch(error => {
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(JSON.stringify({
              id: msg.id,
              result: { errorMessage: String(error?.message ?? error), success: false },
            }));
          }
        });
        return;
      }
      if (verbose && msg.method) log(`<- ${msg.method}`);
      if (client.readyState === WebSocket.OPEN) client.send(raw.toString());
    });

    client.on("message", raw => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "thread/start") {
        msg.params = mergeThreadStart(msg.params, host);
        if (verbose) log(`thread/start cwd=${root} tools=${host.specs.length}`);
      } else if (msg.method === "turn/start") {
        try {
          msg.method = "turn/addUserMessage";
          msg.params = turnStartToAddUserMessage(msg.params, values.model, values.effort);
          if (verbose) log("turn/start -> turn/addUserMessage");
        } catch (error) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
              id: msg.id,
              error: { code: -32602, message: String(error?.message ?? error) },
            }));
          }
          return;
        }
      } else if (verbose && msg.method) {
        log(`-> ${msg.method}`);
      }
      sendUpstream(msg);
    });
    client.on("close", () => {
      closed = true;
      try {
        upstream.close();
      } catch {}
    });
    client.on("error", () => {
      closed = true;
      try {
        upstream.close();
      } catch {}
    });
  });
  server.on("error", error => {
    log(`server error: ${error.message}`);
    process.exitCode = 1;
  });
  server.on("listening", () => {
    log(`listening ws://127.0.0.1:${port} root=${root} model=${values.model} effort=${values.effort}`);
    if (values.task !== undefined) {
      const args = [
        "exec",
        "--remote", `ws://127.0.0.1:${port}`,
        "--model", values.model,
        "-c", `model_reasoning_effort=${values.effort}`,
        "--skip-git-repo-check",
        values.task,
      ];
      if (verbose) log(`spawn ${values.codex} ${args.slice(0, -1).join(" ")} <task>`);
      const child = spawn(values.codex, args, { cwd: root, stdio: "inherit" });
      child.on("exit", code => {
        server.close(() => {
          process.exitCode = code ?? 1;
        });
      });
    }
  });
  return server;
}

const server = startProxy();
process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
