import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { metadataJson } from "./codex-metadata.mjs";
import { orbitSocketOptions } from "./orbit-proxy.mjs";

export const ORBIT_WS_URL = "wss://codex-cloud-backend.chatgpt.com/";
export const DEFAULT_ORBIT_MODEL = "gpt-6.2-astra";
export const DEFAULT_ORBIT_EFFORT = "medium";
export const ORBIT_SERVICE_TIERS = new Set(["fast", "flex", "ultrafast"]);
export const MAX_ORBIT_CONTEXT_WINDOW = 872000;

export function normalizeOrbitServiceTier(value) {
  if (typeof value !== "string") return null;
  const tier = value.trim().toLowerCase();
  return ORBIT_SERVICE_TIERS.has(tier) ? tier : null;
}

export function normalizeOrbitContextWindow(value) {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const num = typeof value === "number"
    ? value
    : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);
  return Number.isSafeInteger(num) && num >= 1 && num <= MAX_ORBIT_CONTEXT_WINDOW ? num : null;
}

export function applyOrbitTurnOptions(params, { serviceTier, contextWindow } = {}) {
  const tier = normalizeOrbitServiceTier(serviceTier);
  const ctx = normalizeOrbitContextWindow(contextWindow);
  const next = { ...params };
  if (tier) next.serviceTier = tier;
  if (ctx != null) next.config = { ...(params?.config || {}), model_context_window: ctx };
  return next;
}

export function buildOrbitHeaders(cred) {
  return {
    Authorization: `Bearer ${cred.accessToken}`,
    ...(cred.accountId && { "ChatGPT-Account-Id": cred.accountId }),
    originator: "Codex Desktop",
    "User-Agent": "Codex Desktop/26.1201.41126 (Macintosh; arm64)",
    "X-OpenAI-Product-Sku": "aeon",
  };
}

export function buildThreadStartParams(model, effort = DEFAULT_ORBIT_EFFORT, overrides = {}) {
  return {
    model, cwd: "/tmp", ephemeral: false,
    config: {
      model_reasoning_effort: effort,
      responsesapi_client_metadata: { aeon_kind: "orbit" },
    },
    approvalPolicy: "on-request", approvalsReviewer: "auto_review",
    mode: "durable", threadStartKind: "aeon", serviceName: "orbit_cca_desktop",
    ...overrides,
  };
}

export function buildAddUserMessageParams({ threadId, model, text, effort = DEFAULT_ORBIT_EFFORT, images = [], serviceTier }) {
  const tier = normalizeOrbitServiceTier(serviceTier);
  return {
    threadId, clientUserMessageId: randomUUID(), messageThreadId: randomUUID(),
    model, effort, summary: "auto",
    ...(tier ? { serviceTier: tier } : {}),
    input: [{ type: "text", text }, ...images.map(url => ({ type: "image", url }))],
  };
}

const freshStats = () => ({
  calls: 0, ok: 0, errors: 0, lastStatus: null, lastError: null, lastAt: null,
});
const totals = freshStats();
let latestThread = null;
const abortError = () => new DOMException("Request aborted", "AbortError");

export class OrbitClient {
  constructor(cred, {
    url = ORBIT_WS_URL, WebSocketImpl = WebSocket, connectTimeoutMs = 15000,
    rpcTimeoutMs = 40000, turnTimeoutMs = 240000, effort = DEFAULT_ORBIT_EFFORT,
    serviceTier = null, contextWindow = null,
    cwd, dynamicTools, developerInstructions, toolExecutor, onToolCall,
  } = {}) {
    Object.assign(this, {
      cred, url, WebSocketImpl, connectTimeoutMs, rpcTimeoutMs, turnTimeoutMs, effort,
      serviceTier: normalizeOrbitServiceTier(serviceTier),
      contextWindow: normalizeOrbitContextWindow(contextWindow),
      toolExecutor, onToolCall,
    });
    this.threadOptions = {
      ...(cwd ? {
        cwd,
        sandbox: "danger-full-access",
        runtime_workspace_roots: [cwd],
      } : {}),
      ...(Array.isArray(dynamicTools) && dynamicTools.length > 0 ? { dynamicTools } : {}),
      ...(typeof developerInstructions === "string" && developerInstructions.trim()
        ? { developerInstructions: developerInstructions.trim() }
        : {}),
    };
    this.stats = freshStats();
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.seq = 0;
    this.threadId = null;
  }

  disconnect(ws, error) {
    if (!ws || this.ws !== ws) return;
    this.ws = null;
    this.connecting = null;
    this.threadId = this.threadModel = null;
    this.openController?.abort(error);
    for (const request of this.pending.values()) request.reject(error);
    this.turn?.reject(error);
    if (ws.readyState < WebSocket.CLOSING) ws.terminate();
  }

  close() {
    this.disconnect(this.ws, new Error("Orbit socket closed"));
  }

  async connect() {
    if (this.connecting) return this.connecting;
    if (this.ws?.readyState === WebSocket.OPEN) return;
    this.close();
    const ws = new this.WebSocketImpl(this.url, orbitSocketOptions(this.url, buildOrbitHeaders(this.cred)));
    this.ws = ws;
    const controller = new AbortController();
    this.openController = controller;
    ws.on("error", error => this.disconnect(ws, error));
    ws.on("close", () => this.disconnect(ws, new Error("Orbit socket closed")));
    ws.on("message", raw => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      const request = this.pending.get(msg.id);
      if (request) {
        if (msg.error != null) {
          request.reject(Object.assign(new Error(`${request.method}: ${JSON.stringify(msg.error)}`), {
            rpcError: msg.error,
          }));
        } else request.resolve(msg.result);
      } else if (msg.method === "item/tool/call" && this.toolExecutor) {
        this.handleToolCall(ws, msg);
      } else if (msg.method) this.turn?.receive(msg.method, msg.params ?? {});
    });
    this.connecting = (async () => {
      const timer = setTimeout(() => controller.abort(new Error("Orbit connection timed out")), this.connectTimeoutMs);
      try {
        await once(ws, "open", { signal: controller.signal });
        clearTimeout(timer);
        if (this.ws !== ws) throw new Error("Orbit socket closed");
        await this.rpc("initialize", {
          clientInfo: { name: "codex-desktop", title: "Codex Desktop", version: "0.175.0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        this.disconnect(ws, reason);
        throw reason;
      } finally {
        clearTimeout(timer);
        if (this.ws === ws) this.connecting = null;
      }
    })();
    return this.connecting;
  }

  async rpc(method, params, timeoutMs = this.rpcTimeoutMs) {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) throw new Error("Orbit socket is not open");
    const id = ++this.seq;
    const request = Promise.withResolvers();
    const timer = setTimeout(() => request.reject(new Error(`${method} timed out`)), timeoutMs);
    this.pending.set(id, { ...request, method });
    try {
      ws.send(JSON.stringify({ id, method, params }), error => {
        if (error) request.reject(error);
      });
      return await request.promise;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async startThread(model) {
    await this.connect();
    const startParams = applyOrbitTurnOptions(
      buildThreadStartParams(model, this.effort, this.threadOptions),
      { serviceTier: this.serviceTier, contextWindow: this.contextWindow },
    );
    const result = await this.rpc("thread/start", startParams);
    const id = result?.thread?.id;
    if (!id) throw new Error("thread/start returned no thread id");
    this.threadModel = model;
    return this.threadId = id;
  }

  async handleToolCall(ws, msg) {
    const params = msg.params ?? {};
    let args = params.arguments ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = { value: args }; }
    }
    let result;
    try {
      result = await this.toolExecutor(params.tool, args, params);
    } catch (error) {
      result = { errorMessage: String(error?.message ?? error), success: false };
    }
    try {
      await this.onToolCall?.({
        tool: params.tool,
        arguments: args,
        callId: params.callId,
        threadId: params.threadId,
        turnId: params.turnId,
        result,
      });
    } catch {}
    if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: msg.id, result }));
    }
  }

  async chat({ model = DEFAULT_ORBIT_MODEL, prompt, onDelta, signal, images = [] }) {
    const counters = this.shared ? [this.stats, totals] : [this.stats];
    for (const stats of counters) stats.calls++;
    const cancelled = Promise.withResolvers();
    let active = false;
    const abort = () => {
      cancelled.reject(abortError());
      if (active) this.close();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const work = this.queue.then(async () => {
      if (signal?.aborted) throw abortError();
      active = true;
      try {
        await this.connect();
        if (!this.threadId || this.threadModel !== model) await this.startThread(model);
        return await this.runTurn(model, prompt, onDelta, images);
      } finally {
        active = false;
      }
    });
    this.queue = work.catch(() => {});
    let failure;
    try {
      return await Promise.race([work, cancelled.promise]);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      for (const stats of counters) {
        stats[failure ? "errors" : "ok"]++;
        stats.lastStatus = failure ? "error" : "ok";
        stats.lastError = failure?.message ?? null;
        stats.lastAt = new Date().toISOString();
      }
      if (this.shared) latestThread = this.threadId;
    }
  }

  async runTurn(model, prompt, onDelta, images) {
    const params = buildAddUserMessageParams({
      threadId: this.threadId, model, text: prompt, effort: this.effort, images,
    });
    for (let attempt = 0; ; attempt++) {
      let text = "";
      const done = Promise.withResolvers();
      let ourTurnId;
      const completedIds = new Set();
      const completionErrors = new Map();

      function finish(turnError) {
        if (turnError != null) {
          done.reject(new Error(`turn error: ${JSON.stringify(turnError)}`));
        } else {
          done.resolve({ text });
        }
      }

      function setTurnId(id) {
        if (id == null) {
          // Reply carried no turn id (older backends): accept the first completion.
          ourTurnId = ANY_TURN;
          const [first] = completedIds;
          if (first != null) finish(completionErrors.get(first));
          return;
        }
        ourTurnId = id;
        if (completedIds.has(id)) finish(completionErrors.get(id));
      }

      this.turn = {
        reject: done.reject,
        receive(method, p) {
          try {
            if (method.startsWith("item/") && typeof ourTurnId === "string"
                && p.turnId != null && p.turnId !== ourTurnId) return;
            // Our turn id comes only from the turn/addUserMessage reply; turn/started may
            // belong to the thread bootstrap turn, whose early turn/completed must be ignored.
            if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
              text += p.delta;
              onDelta?.(p.delta);
            } else if (method === "item/completed" && p.item?.type === "agentMessage"
                       && typeof p.item.text === "string") {
              text = p.item.text;
            } else if (method === "turn/completed") {
              const id = p.turn?.id;
              if (id == null) return;
              if (ourTurnId === id || ourTurnId === ANY_TURN) {
                finish(p.turn.error);
              } else if (ourTurnId == null && !completedIds.has(id)) {
                completedIds.add(id);
                if (p.turn.error != null) completionErrors.set(id, p.turn.error);
              }
            } else if (method === "error") throw new Error(`upstream error: ${JSON.stringify(p)}`);
          } catch (error) { done.reject(error); }
        },
      };
      const timer = setTimeout(() => done.reject(new Error("Orbit turn timed out")), this.turnTimeoutMs);
      try {
        const turnParams = this.serviceTier ? { ...params, serviceTier: this.serviceTier } : params;
        const admission = this.rpc("turn/addUserMessage", turnParams)
          .then(result => setTurnId(result?.turn?.id));
        const [, result] = await Promise.all([admission, done.promise]);
        return result;
      } catch (error) {
        if (!error.rpcError || attempt > 0) {
          this.close();
          throw error;
        }
      } finally {
        clearTimeout(timer);
        this.turn = null;
      }
      this.threadId = null;
      params.threadId = await this.startThread(model);
    }
  }
}

const ANY_TURN = Symbol("anyTurn");
const shared = new Map();
export function getSharedOrbitClient(cred, opts) {
  const key = cred.accountId || cred.email || cred.accessToken;
  const current = shared.get(key);
  if (current && current.cred.accessToken === cred.accessToken) {
    if (opts?.effort !== undefined && opts.effort !== current.effort) {
      current.effort = opts.effort;
      current.threadId = null;
    }
    if (opts?.serviceTier !== undefined) {
      const nextTier = normalizeOrbitServiceTier(opts.serviceTier);
      if (nextTier !== current.serviceTier) {
        current.serviceTier = nextTier;
        current.threadId = null;
      }
    }
    if (opts?.contextWindow !== undefined) {
      const nextCtx = normalizeOrbitContextWindow(opts.contextWindow);
      if (nextCtx !== current.contextWindow) {
        current.contextWindow = nextCtx;
        current.threadId = null;
      }
    }
    return current;
  }
  current?.close();
  const client = new OrbitClient({ ...cred }, opts);
  client.shared = true;
  shared.set(key, client);
  return client;
}

export function getOrbitStats() {
  return { ...totals, threadId: latestThread };
}

const imageTypes = new Set(["image_url", "input_image", "image"]);
const fileTypes = new Set(["input_file", "file", "document"]);

export function nonTextInput(protocol, body) {
  const items = protocol === "responses" ? body.input : body.messages;
  let hasImage = false;
  for (const item of Array.isArray(items) ? items : []) {
    const parts = Array.isArray(item?.content) ? [item, ...item.content] : [item];
    if (parts.some(part => fileTypes.has(part?.type))) return "files";
    if (parts.some(part => imageTypes.has(part?.type))) hasImage = true;
  }
  if (hasImage) return "images";
  if ([body.tools, body.functions].some(list => Array.isArray(list) && list.length > 0)) return "tools";
  return "";
}

export function resolveOrbitEffort(optionValue) {
  const option = typeof optionValue === "string" ? optionValue.trim() : "";
  const value = option || process.env.CHATGPT_DOT_ORBIT_EFFORT?.trim();
  return value ? value.toLowerCase() : DEFAULT_ORBIT_EFFORT;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(p => ["text", "input_text", "output_text"].includes(p?.type))
    .map(p => p.text ?? "").join("");
}

export function requestToPrompt(protocol, body) {
  const systems = [];
  const messages = [];
  const system = contentText(protocol === "responses" ? body.instructions : body.system);
  if (system) systems.push({ role: "system", text: system });
  const input = protocol === "responses" ? body.input : body.messages;
  for (const msg of typeof input === "string" ? [{ content: input }] : input ?? []) {
    if (!msg || msg.content == null) continue;
    const role = msg.role || "user";
    (role === "system" ? systems : messages).push({ role, text: contentText(msg.content) });
  }
  if (!systems.length && messages.length === 1 && messages[0].role === "user") return messages[0].text;
  return [...systems, ...messages].map(({ role, text }) => `[${role}]\n${text}`).join("\n\n");
}

export async function executeOrbitRequest({
  protocol, body, cred, client, effort, serviceTier, contextWindow, signal, onComplete, metadataKind,
}) {
  const model = body.model?.split("/").pop() || DEFAULT_ORBIT_MODEL;
  const prompt = requestToPrompt(protocol, body);
  const clientOpts = {};
  if (effort !== undefined) clientOpts.effort = effort;
  if (serviceTier !== undefined) clientOpts.serviceTier = serviceTier;
  if (contextWindow !== undefined) clientOpts.contextWindow = contextWindow;
  // The desktop gives titles 30 seconds, including any time spent in the shared queue.
  // Keep background tasks out of the user's conversation and buffer their JSON until valid.
  async function complete(requestSignal, onDelta) {
    if (!metadataKind) {
      const sharedClient = client ?? getSharedOrbitClient(cred, clientOpts);
      return sharedClient.chat({ model, prompt, signal: requestSignal, onDelta });
    }
    const title = metadataKind === "title";
    for (let attempt = 0; ; attempt++) {
      requestSignal?.throwIfAborted();
      const deadline = title ? AbortSignal.timeout(attempt === 0 ? 12000 : 14000) : null;
      const signal = deadline && requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline ?? requestSignal;
      const isolated = new OrbitClient(cred, { ...clientOpts, developerInstructions: body.instructions });
      try {
        const { text } = await isolated.chat({ model, prompt, signal });
        return { text: metadataJson(metadataKind, text) };
      } catch (error) {
        requestSignal?.throwIfAborted();
        if (!deadline?.aborted) throw error;
        if (attempt > 0) throw new Error("Dot 生成会话标题超时");
      } finally {
        isolated.close();
      }
    }
  }
  const chat = protocol === "chat";
  const anthropic = protocol === "anthropic";
  const id = (chat ? "chatcmpl-" : anthropic ? "msg_" : "resp_") + randomUUID();
  const itemId = `msg_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = { input_tokens: 0, output_tokens: 0 };

  function result(text) {
    if (chat) return {
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    if (anthropic) return {
      id, type: "message", role: "assistant", model, content: [{ type: "text", text }],
      stop_reason: "end_turn", stop_sequence: null, usage,
    };
    return {
      id, object: "response", created_at: created, status: "completed", model,
      output: [{ type: "message", id: itemId, status: "completed", role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }] }],
      output_text: text, usage: { ...usage, total_tokens: 0 },
    };
  }

  function errorBody(error) {
    const message = error?.message ?? String(error);
    return anthropic ? { type: "error", error: { type: "api_error", message } }
      : { error: { message, type: "upstream_error", code: "orbit_error" } };
  }

  if (body.stream !== true) {
    try {
      const { text } = await complete(signal);
      await onComplete?.({ model, usage: null });
      return Response.json(result(text));
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      return Response.json(errorBody(error), { status: 502 });
    }
  }

  const cancel = new AbortController();
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const write = frame => {
        if (!cancel.signal.aborted) controller.enqueue(encoder.encode(frame));
      };
      const event = (type, fields) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      const chunk = (delta, finish_reason = null) => write(`data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      const location = { item_id: itemId, output_index: 0, content_index: 0 };
      let received = false;
      function onDelta(delta) {
        if (!delta) return;
        received = true;
        if (chat) chunk({ content: delta });
        else if (anthropic) event("content_block_delta", { index: 0, delta: { type: "text_delta", text: delta } });
        else event("response.output_text.delta", { ...location, delta });
      }
      try {
        if (chat) chunk({ role: "assistant" });
        else if (anthropic) {
          event("message_start", { message: { ...result(""), content: [], stop_reason: null } });
          event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        } else event("response.created", { response: { ...result(""), status: "in_progress", output: [], usage: null } });
        const { text } = await complete(signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal, onDelta);
        if (metadataKind) event("response.output_item.added", {
          output_index: 0, item: { ...result("").output[0], status: "in_progress", content: [] },
        });
        if (!received) onDelta(text);
        await onComplete?.({ model, usage: null });
        if (chat) {
          chunk({}, "stop");
          write("data: [DONE]\n\n");
        } else if (anthropic) {
          event("content_block_stop", { index: 0 });
          event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } });
          event("message_stop", {});
        } else {
          event("response.output_text.done", { ...location, text });
          if (metadataKind) event("response.output_item.done", { output_index: 0, item: result(text).output[0] });
          event("response.completed", { response: result(text) });
        }
      } catch (error) {
        event("error", errorBody(error));
      } finally {
        if (!cancel.signal.aborted) controller.close();
      }
    },
    cancel() { cancel.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}
