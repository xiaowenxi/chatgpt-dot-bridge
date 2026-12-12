#!/usr/bin/env node
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync,
} from "node:zlib";
import WebSocket from "ws";
import { readLocalCodexAuth } from "../../lib/auth.mjs";
import {
  ORBIT_WS_URL, buildOrbitHeaders, buildThreadStartParams,
} from "../../lib/orbit-client.mjs";

const MODEL = "gpt-6.3-astra";
const EFFORT = "medium";
const MAX_IMAGES = 4;

const usage = `Usage:
  node experiments/images/orbit-http-images.mjs [--root DIR] [--port N] [--log FILE] [--max-images N]

Local OpenAI Responses HTTP endpoint backed only by the Orbit WebSocket.
Accepts ${MODEL} (${EFFORT}) and forwards text plus user input images.`;

const { values } = parseArgs({
  options: {
    root: { type: "string", default: "/tmp" },
    port: { type: "string", default: "14333" },
    log: { type: "string" },
    "max-images": { type: "string", default: String(MAX_IMAGES) },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}
const root = realpathSync(resolve(values.root));
if (!statSync(root).isDirectory()) {
  process.stderr.write(`orbit-http-images: not a directory: ${root}\n`);
  process.exit(2);
}
const port = Number.parseInt(values.port, 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("orbit-http-images: invalid port\n");
  process.exit(2);
}
const maxImages = Number.parseInt(values["max-images"], 10);
if (!Number.isInteger(maxImages) || maxImages < 0) {
  process.stderr.write("orbit-http-images: invalid --max-images\n");
  process.exit(2);
}
const auth = readLocalCodexAuth();
if (!auth?.accessToken) {
  process.stderr.write("orbit-http-images: no local Codex login\n");
  process.exit(1);
}
const logPath = values.log ? resolve(values.log) : null;

function log(event, fields = {}) {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(fields)}`;
  process.stderr.write(`orbit-http-images: ${line}\n`);
  if (logPath) appendFileSync(logPath, `${line}\n`);
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(part => part && ["text", "input_text", "output_text"].includes(part.type))
    .map(part => part.text ?? "")
    .join("");
}

function requestPrompt(body) {
  const sections = [];
  const instructions = contentText(body.instructions);
  if (instructions) sections.push(`[developer]\n${instructions}`);
  const input = body.input;
  if (typeof input === "string") {
    sections.push(`[user]\n${input}`);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      const text = contentText(item.content);
      if (text) sections.push(`[${item.role || "user"}]\n${text}`);
    }
  }
  return sections.join("\n\n");
}

function imageUrlFromPart(part) {
  if (!part || typeof part !== "object") return null;
  if (!["input_image", "image_url", "image"].includes(part.type)) return null;
  let raw = part.image_url ?? part.url;
  if (raw && typeof raw === "object") raw = raw.url;
  if (!raw && part.source?.type === "base64" && part.source.data) {
    const mediaType = part.source.media_type || "image/png";
    raw = `data:${mediaType};base64,${part.source.data}`;
  }
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  return /^(data:image\/[a-z0-9.+-]+;base64,|https?:\/\/)/i.test(url) ? url : null;
}

function summarizeImageUrl(url) {
  if (url.startsWith("data:")) {
    const match = url.match(/^data:([^;,]+);base64,(.*)$/s);
    const base64 = match?.[2] ?? "";
    return {
      kind: "data",
      mediaType: match?.[1] ?? "unknown",
      base64Chars: base64.length,
      bytes: Math.floor(base64.length * 3 / 4),
    };
  }
  try {
    const parsed = new URL(url);
    return { kind: "http", host: parsed.host, pathChars: parsed.pathname.length };
  } catch {
    return { kind: "invalid" };
  }
}

function summarizeInput(input) {
  const parts = [];
  if (typeof input === "string") return [{ kind: "string", chars: input.length }];
  if (!Array.isArray(input)) return parts;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue;
        const imageUrl = imageUrlFromPart(part);
        parts.push({
          role: item.role ?? null,
          type: part.type ?? null,
          keys: Object.keys(part).sort(),
          ...(typeof part.detail === "string" ? { detail: part.detail } : {}),
          ...(imageUrl ? { image: summarizeImageUrl(imageUrl) } : {}),
        });
      }
    } else {
      const imageUrl = imageUrlFromPart(item);
      parts.push({
        role: item.role ?? null,
        type: item.type ?? null,
        keys: Object.keys(item).sort(),
        ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        ...(imageUrl ? { image: summarizeImageUrl(imageUrl) } : {}),
      });
    }
  }
  return parts;
}

function collectImages(body) {
  const images = [];
  const seen = new Set();
  const visit = node => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== "object") return;
    const url = imageUrlFromPart(node);
    if (url && !seen.has(url)) {
      seen.add(url);
      images.push(url);
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(body.input);
  return images;
}

function responseBody(text, { model }) {
  const created = Math.floor(Date.now() / 1000);
  const output = [{
    type: "message",
    id: `msg_${randomUUID()}`,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  }];
  return {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: created,
    status: "completed",
    model,
    output,
    output_text: text,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

function sendSse(res, { text, model }) {
  const response = responseBody(text, { model });
  const itemId = response.output[0].id;
  const base = { ...response, status: "in_progress", output: [] };
  const location = {
    item_id: itemId,
    output_index: 0,
    content_index: 0,
  };
  const write = (type, fields) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  };
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  write("response.created", { response: base });
  write("response.output_item.added", {
    output_index: 0,
    item: {
      type: "message",
      id: itemId,
      status: "in_progress",
      role: "assistant",
      content: [],
    },
  });
  write("response.content_part.added", {
    ...location,
    part: { type: "output_text", text: "", annotations: [] },
  });
  write("response.output_text.delta", { ...location, delta: text });
  write("response.output_text.done", { ...location, text });
  write("response.content_part.done", {
    ...location,
    part: { type: "output_text", text, annotations: [] },
  });
  write("response.output_item.done", { output_index: 0, item: response.output[0] });
  write("response.completed", { response });
  res.end();
}

async function runOrbit({ prompt, images, requestId }) {
  const ws = new WebSocket(ORBIT_WS_URL, { headers: buildOrbitHeaders(auth) });
  const pending = new Map();
  let seq = 0;
  let turnId = null;
  let text = "";
  const completed = Promise.withResolvers();
  let finished = false;

  const rpc = (method, params, timeoutMs = 40000) => {
    const id = ++seq;
    const promise = Promise.withResolvers();
    const timer = setTimeout(() => promise.reject(new Error(`${method} timed out`)), timeoutMs);
    pending.set(id, { ...promise, timer, method });
    ws.send(JSON.stringify({ id, method, params }), error => {
      if (error) promise.reject(error);
    });
    return promise.promise.finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  };

  const finish = error => {
    if (finished) return;
    finished = true;
    completed.resolve({ text, error });
  };

  const turnTimer = setTimeout(() => finish(new Error("Orbit turn timed out")), 240000);
  ws.on("unexpected-response", (_request, response) => {
    finish(new Error(`Orbit HTTP ${response.statusCode}`));
  });
  ws.on("error", error => finish(error));
  ws.on("close", (code, reason) => {
    finish(new Error(`Orbit socket closed ${code} ${reason?.toString?.() ?? ""}`));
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
      if (msg.error != null) request.reject(new Error(`${request.method}: ${JSON.stringify(msg.error)}`));
      else request.resolve(msg.result);
      return;
    }

    const params = msg.params ?? {};
    if (msg.method === "item/tool/call") {
      log("unexpected_tool_call", {
        requestId,
        tool: params.tool,
        orbitThreadId: params.threadId,
        orbitTurnId: params.turnId,
      });
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          id: msg.id,
          result: { success: false, errorMessage: "tools are not part of the image experiment" },
        }));
      }
      return;
    }

    if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      if (turnId == null || params.turnId == null || params.turnId === turnId) {
        text += params.delta;
      }
    } else if (msg.method === "item/completed" && params.item?.type === "agentMessage"
               && typeof params.item.text === "string") {
      if (turnId == null || params.turnId == null || params.turnId === turnId) {
        text = params.item.text;
      }
    } else if (msg.method === "turn/completed") {
      const id = params.turn?.id;
      if (id == null || turnId == null || id === turnId) {
        finish(params.turn?.error == null ? null : new Error(JSON.stringify(params.turn.error)));
      }
    } else if (msg.method === "error") {
      log("upstream_error", { requestId, params });
    }
  });

  try {
    await once(ws, "open");
    await rpc("initialize", {
      clientInfo: { name: "codex-desktop", title: "Codex Desktop", version: "0.175.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    const started = await rpc("thread/start", {
      ...buildThreadStartParams(MODEL, EFFORT),
      cwd: root,
      sandbox: "danger-full-access",
      runtime_workspace_roots: [root],
      developerInstructions: [
        "This is an image-input experiment.",
        "The user may attach images. Inspect each attached image directly.",
        "Do not claim that you cannot see an attached image unless the request contains no image.",
      ].join("\n"),
    });
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    log("orbit_thread", {
      requestId,
      model: MODEL,
      effort: EFFORT,
      cwd: root,
      threadId,
      images: images.length,
    });
    const admission = await rpc("turn/addUserMessage", {
      threadId,
      clientUserMessageId: randomUUID(),
      messageThreadId: randomUUID(),
      model: MODEL,
      effort: EFFORT,
      summary: "auto",
      input: [
        { type: "text", text: prompt },
        ...images.map(url => ({ type: "image", url })),
      ],
    });
    turnId = admission?.turn?.id ?? null;
    log("orbit_turn", { requestId, threadId, turnId, images: images.length });
    const result = await completed.promise;
    if (result.error) throw result.error;
    return result;
  } finally {
    clearTimeout(turnTimer);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Orbit request finished"));
    }
    pending.clear();
    try {
      ws.close();
    } catch {}
  }
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > 24 * 1024 * 1024) {
        reject(new Error("request body exceeds 24 MB"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      const encoding = String(req.headers["content-encoding"] || "").toLowerCase();
      try {
        if (encoding === "zstd") body = zstdDecompressSync(body);
        else if (encoding === "gzip") body = gunzipSync(body);
        else if (encoding === "deflate") body = inflateSync(body);
        else if (encoding === "br") body = brotliDecompressSync(body);
      } catch (error) {
        reject(new Error(`cannot decode ${encoding} body: ${error.message}`));
        return;
      }
      resolveBody(body.toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, model: MODEL, effort: EFFORT, root, maxImages });
    return;
  }
  if (req.method !== "POST" || !/\/(v1\/)?responses\/?$/.test(pathname)) {
    sendJson(res, 404, { error: { message: "not found" } });
    return;
  }

  const requestId = randomUUID();
  try {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      log("invalid_json", {
        requestId,
        contentType: req.headers["content-type"],
        contentEncoding: req.headers["content-encoding"],
        bytes: Buffer.byteLength(raw),
        prefix: raw.slice(0, 240),
      });
      sendJson(res, 400, { error: { message: "invalid JSON" } });
      return;
    }
    const model = String(body.model || "").split("/").pop();
    if (model !== MODEL) {
      sendJson(res, 400, {
        error: { message: `this prototype only accepts ${MODEL}, got ${model || "(empty)"}` },
      });
      return;
    }
    const images = collectImages(body);
    if (images.length > maxImages) {
      sendJson(res, 400, {
        error: { message: `too many images: ${images.length}, max ${maxImages}` },
      });
      return;
    }
    const prompt = requestPrompt(body);
    if (!prompt.trim()) {
      sendJson(res, 400, { error: { message: "empty prompt" } });
      return;
    }
    log("http_request", {
      requestId,
      pathname,
      model,
      effort: EFFORT,
      stream: body.stream === true,
      promptChars: prompt.length,
      images: images.map(summarizeImageUrl),
      input: summarizeInput(body.input),
    });
    const result = await runOrbit({ prompt, images, requestId });
    log("http_response", { requestId, text: result.text, images: images.length });
    if (body.stream === true) sendSse(res, { text: result.text, model });
    else sendJson(res, 200, responseBody(result.text, { model }));
  } catch (error) {
    log("proxy_error", { requestId, error: String(error?.stack ?? error) });
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: { message: String(error?.message ?? error), type: "orbit_error" },
      });
    }
  }
});

server.on("error", error => {
  log("server_error", { error: String(error?.message ?? error) });
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  log("listening", {
    host: "127.0.0.1", port, root, model: MODEL, effort: EFFORT, maxImages, logPath,
  });
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
