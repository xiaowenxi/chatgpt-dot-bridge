#!/usr/bin/env node
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "14332" },
    dir: { type: "string", default: "/tmp/mcp-echo-20261212" },
  },
});
const port = Number.parseInt(values.port, 10);
let requestCount = 0;

function log(event, fields = {}) {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(fields)}\n`;
  appendFileSync(`${values.dir}/mock.log`, line);
  process.stderr.write(line);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      const encoding = String(req.headers["content-encoding"] || "").toLowerCase();
      try {
        if (encoding === "zstd") body = zstdDecompressSync(body);
        else if (encoding === "gzip") body = gunzipSync(body);
        else if (encoding === "deflate") body = inflateSync(body);
        else if (encoding === "br") body = brotliDecompressSync(body);
      } catch (caught) {
        reject(caught);
        return;
      }
      resolve(body.toString("utf8"));
    });
    req.on("error", reject);
  });
}

function toolNames(body) {
  const names = [];
  const visit = value => {
    if (!value || typeof value !== "object") return;
    if (typeof value.name === "string") names.push(value.name);
    if (value.function && typeof value.function.name === "string") names.push(value.function.name);
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === "object") visit(child);
    }
  };
  visit(body.tools);
  return [...new Set(names)];
}

function findEchoTool(body) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  for (const tool of tools) {
    if (tool?.type !== "namespace" || typeof tool.name !== "string") continue;
    const inner = Array.isArray(tool.tools)
      ? tool.tools.find(candidate => candidate?.name === "echo")
      : null;
    if (inner) {
      return {
        name: inner.name,
        namespace: tool.name,
        wireName: `${tool.name}__${inner.name}`,
      };
    }
  }
  const names = toolNames(body);
  const flat = names.find(name => name === "echo")
    ?? names.find(name => name.endsWith("__echo"))
    ?? names.find(name => name.toLowerCase().includes("echo"));
  return flat ? { name: flat, namespace: null, wireName: flat } : null;
}

function priorCallOutput(body) {
  const input = Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    if (item?.type === "function_call_output") {
      return { callId: item.call_id, output: outputText(item.output) };
    }
  }
  return null;
}

function outputText(output) {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return JSON.stringify(output);
  return output
    .map(part => {
      if (typeof part === "string") return part;
      if (typeof part?.text === "string") return part.text;
      return JSON.stringify(part);
    })
    .join("\n");
}

function responseBase(model) {
  return {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output: [],
    output_text: "",
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
}

function startSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

function writeEvent(res, type, fields) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

function sendFunctionCall(res, { name, namespace, model }) {
  const response = responseBase(model);
  const item = {
    type: "function_call",
    id: `fc_${randomUUID()}`,
    call_id: `call_${randomUUID()}`,
    name,
    ...(namespace ? { namespace } : {}),
    arguments: JSON.stringify({ text: "hello-from-codex-mcp" }),
    status: "completed",
  };
  response.output = [item];
  const inProgress = { ...response, status: "in_progress", output: [] };
  const pendingItem = { ...item, status: "in_progress", arguments: "" };
  startSse(res);
  writeEvent(res, "response.created", { response: inProgress });
  writeEvent(res, "response.output_item.added", { output_index: 0, item: pendingItem });
  writeEvent(res, "response.function_call_arguments.delta", {
    item_id: item.id,
    output_index: 0,
    delta: item.arguments,
  });
  writeEvent(res, "response.function_call_arguments.done", {
    item_id: item.id,
    output_index: 0,
    arguments: item.arguments,
  });
  writeEvent(res, "response.output_item.done", { output_index: 0, item });
  writeEvent(res, "response.completed", { response });
  res.end();
  return item;
}

function sendMessage(res, { text, model }) {
  const response = responseBase(model);
  const item = {
    type: "message",
    id: `msg_${randomUUID()}`,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  response.output = [item];
  response.output_text = text;
  const location = { item_id: item.id, output_index: 0, content_index: 0 };
  const inProgress = { ...response, status: "in_progress", output: [] };
  startSse(res);
  writeEvent(res, "response.created", { response: inProgress });
  writeEvent(res, "response.output_item.added", {
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  writeEvent(res, "response.content_part.added", {
    ...location,
    part: { type: "output_text", text: "", annotations: [] },
  });
  writeEvent(res, "response.output_text.delta", { ...location, delta: text });
  writeEvent(res, "response.output_text.done", { ...location, text });
  writeEvent(res, "response.content_part.done", {
    ...location,
    part: { type: "output_text", text, annotations: [] },
  });
  writeEvent(res, "response.output_item.done", { output_index: 0, item });
  writeEvent(res, "response.completed", { response });
  res.end();
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
  if (req.method === "GET" && pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, requests: requestCount }));
    return;
  }
  if (req.method !== "POST" || !/\/responses\/?$/.test(pathname)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }

  const requestId = ++requestCount;
  try {
    const raw = await readBody(req);
    const body = JSON.parse(raw);
    const file = `${values.dir}/codex-request-${requestId}.json`;
    writeFileSync(file, JSON.stringify(body, null, 2));
    const names = toolNames(body);
    const callOutput = priorCallOutput(body);
    log("request", {
      requestId,
      model: body.model,
      stream: body.stream,
      tools: names,
      echoTool: findEchoTool(body)?.wireName ?? null,
      hasCallOutput: Boolean(callOutput),
      file,
    });

    if (callOutput) {
      const text = `MCP_TOOL_OUTPUT:${String(callOutput.output)}`;
      log("final", { requestId, text });
      sendMessage(res, { text, model: body.model });
      return;
    }

    const name = findEchoTool(body);
    if (!name) {
      sendMessage(res, {
        text: `NO_ECHO_TOOL:${names.join(",")}`,
        model: body.model,
      });
      return;
    }
    const item = sendFunctionCall(res, {
      name: name.name,
      namespace: name.namespace,
      model: body.model,
    });
    log("function_call", { requestId, name: item.name, callId: item.call_id });
  } catch (caught) {
    log("error", { requestId, error: String(caught?.stack ?? caught) });
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(caught?.message ?? caught) } }));
    }
  }
});

server.listen(port, "127.0.0.1", () => log("listening", { port, dir: values.dir }));
