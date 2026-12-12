#!/usr/bin/env node
import { createInterface } from "node:readline";

const SERVER_INFO = { name: "mcp-echo", version: "0.1.0" };
const PROTOCOL_VERSION = "2025-06-18";
const TOOL = {
  name: "echo",
  description: "Return the supplied text prefixed with ECHO:.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Text to echo back." },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function handle(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
  const { id, method, params = {} } = message;
  const isNotification = id == null;

  if (method === "initialize") {
    result(id, {
      protocolVersion: typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "ping") {
    if (!isNotification) result(id, {});
    return;
  }
  if (method === "tools/list") {
    result(id, { tools: [TOOL] });
    return;
  }
  if (method === "tools/call") {
    if (params.name !== TOOL.name) {
      result(id, {
        content: [{ type: "text", text: `Unknown tool: ${String(params.name)}` }],
        isError: true,
      });
      return;
    }
    const text = params.arguments?.text;
    if (typeof text !== "string") {
      result(id, {
        content: [{ type: "text", text: "echo requires a string argument named text" }],
        isError: true,
      });
      return;
    }
    result(id, { content: [{ type: "text", text: `ECHO:${text}` }] });
    return;
  }
  if (!isNotification) error(id, -32601, `Method not found: ${method}`);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  try {
    handle(message);
  } catch (caught) {
    if (message?.id != null) error(message.id, -32603, String(caught?.message ?? caught));
  }
});
