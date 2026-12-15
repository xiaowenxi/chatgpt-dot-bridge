#!/usr/bin/env node
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { readLocalCodexAuth } from "../lib/auth.mjs";
import {
  DEFAULT_ORBIT_EFFORT, DEFAULT_ORBIT_MODEL, ORBIT_WS_URL, buildOrbitHeaders,
} from "../lib/orbit-client.mjs";
import { orbitSocketOptions } from "../lib/orbit-proxy.mjs";

const usage = `Usage: node tools/orbit-tools-probe.mjs [--model MODEL] [--effort LEVEL] [--prompt TEXT]

Sends one Orbit turn with a dynamic "echo" tool registered at thread/start.
If Orbit supports dynamic tools, the server sends an "item/tool/call" request;
this probe answers it and prints the final agent text.`;

const { values } = parseArgs({
  options: {
    model: { type: "string", default: DEFAULT_ORBIT_MODEL },
    effort: { type: "string", default: DEFAULT_ORBIT_EFFORT },
    prompt: {
      type: "string",
      default: "你必须调用 echo 工具，参数 text 为 hello-from-orbit。收到工具结果后，把结果原样作为最终回答。",
    },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}

const auth = readLocalCodexAuth();
if (!auth?.accessToken) {
  process.stderr.write("orbit-tools-probe: no local Codex login\n");
  process.exit(1);
}

const toolSpec = {
  type: "function",
  name: "echo",
  description: "Return the given text unchanged.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to echo back." },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

const ws = new WebSocket(ORBIT_WS_URL, orbitSocketOptions(ORBIT_WS_URL, buildOrbitHeaders(auth)));
const pending = new Map();
let seq = 0;
let threadId = null;
let turnId = null;
let text = "";
let toolCalls = 0;
let eventCount = 0;
let finished = false;

function log(line) {
  process.stderr.write(`orbit-tools-probe: ${line}\n`);
}

function send(method, params) {
  const id = ++seq;
  const promise = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
  });
  ws.send(JSON.stringify({ id, method, params }), error => {
    if (error) {
      pending.delete(id);
      promise.catch(() => {});
      reject(error);
    }
  });
  return promise;
}

function respond(id, result) {
  ws.send(JSON.stringify({ id, result }), error => {
    if (error) log(`failed to answer tool call: ${error.message}`);
  });
}

function finish(result) {
  if (finished) return;
  finished = true;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  try {
    ws.close();
  } catch {}
  process.exit(result.ok ? 0 : 1);
}

const timer = setTimeout(() => {
  finish({
    ok: false,
    error: "probe timed out",
    threadId,
    turnId,
    toolCalls,
    eventCount,
    text,
  });
}, 240000);

ws.on("unexpected-response", (_request, response) => {
  finish({ ok: false, error: `unexpected HTTP ${response.statusCode}`, toolCalls, eventCount, text });
});
ws.on("error", error => {
  finish({ ok: false, error: `socket error: ${error.message}`, threadId, turnId, toolCalls, eventCount, text });
});
ws.on("close", (code, reason) => {
  if (!finished) {
    finish({
      ok: false,
      error: `socket closed: ${code} ${reason?.toString?.() ?? ""}`,
      threadId,
      turnId,
      toolCalls,
      eventCount,
      text,
    });
  }
});

ws.on("open", async () => {
  try {
    await send("initialize", {
      clientInfo: { name: "codex-desktop", title: "Codex Desktop", version: "0.175.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    const started = await send("thread/start", {
      model: values.model,
      cwd: "/tmp",
      ephemeral: false,
      config: {
        model_reasoning_effort: values.effort,
        responsesapi_client_metadata: { aeon_kind: "orbit" },
      },
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      mode: "durable",
      threadStartKind: "aeon",
      serviceName: "orbit_cca_desktop",
      dynamicTools: [toolSpec],
    });
    threadId = started?.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    log(`thread=${threadId}`);
    const admission = await send("turn/addUserMessage", {
      threadId,
      clientUserMessageId: randomUUID(),
      messageThreadId: randomUUID(),
      model: values.model,
      effort: values.effort,
      summary: "auto",
      input: [{ type: "text", text: values.prompt }],
    });
    turnId = admission?.turn?.id ?? null;
    log(`turn=${turnId ?? "(none)"}`);
  } catch (error) {
    finish({
      ok: false,
      error: `setup failed: ${error.message}`,
      threadId,
      turnId,
      toolCalls,
      eventCount,
      text,
    });
  }
});

ws.on("message", raw => {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  if (msg.id != null && !msg.method && pending.has(msg.id)) {
    const request = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error != null) request.reject(new Error(`${request.method}: ${JSON.stringify(msg.error)}`));
    else request.resolve(msg.result);
    return;
  }

  if (msg.method) {
    eventCount++;
    const params = msg.params ?? {};
    if (msg.method === "item/tool/call") {
      toolCalls++;
      const tool = params.tool ?? "(unknown)";
      const args = params.arguments ?? {};
      log(`tool call #${toolCalls}: ${tool} arguments=${JSON.stringify(args)}`);
      const echoed = typeof args.text === "string" ? args.text : JSON.stringify(args);
      respond(msg.id, {
        contentItems: [{ type: "inputText", text: `ECHO:${echoed}` }],
        success: true,
      });
      return;
    }
    if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      text += params.delta;
    } else if (msg.method === "item/completed" && params.item?.type === "agentMessage"
               && typeof params.item.text === "string") {
      text = params.item.text;
    } else if (msg.method === "turn/completed") {
      const id = params.turn?.id;
      if (id == null || (turnId != null && id === turnId)) {
        clearTimeout(timer);
        const error = params.turn?.error;
        finish({
          ok: error == null,
          error: error == null ? undefined : JSON.stringify(error),
          threadId,
          turnId,
          toolCalls,
          eventCount,
          text,
        });
      }
    }
    if (msg.method === "error") log(`upstream error: ${JSON.stringify(params).slice(0, 1000)}`);
  }
});
