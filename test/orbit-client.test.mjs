import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import {
  OrbitClient, DEFAULT_ORBIT_MODEL as model, executeOrbitRequest, requestToPrompt,
} from "../lib/orbit-client.mjs";

async function backend(t, { rejectFirst = false, turnError = false } = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const client = new OrbitClient({ accessToken: "test-token", accountId: "acct" }, {
    url: `ws://127.0.0.1:${server.address().port}/`,
  });
  const calls = [], headers = [];
  server.on("connection", (ws, req) => {
    headers.push(req.headers);
    ws.on("message", raw => {
      const { id, method, params } = JSON.parse(raw);
      calls.push({ method, params });
      const send = message => ws.send(JSON.stringify(message));
      if (method === "initialize") return send({ id, result: {} });
      if (method === "thread/start") return send({ id, result: { thread: { id: "thr_1" } } });
      assert.equal(method, "turn/addUserMessage");
      if (rejectFirst) {
        rejectFirst = false;
        return send({ id, error: { message: "thread not found" } });
      }
      send({ id, result: {} });
      for (const delta of ["PO", "NG"]) send({ method: "item/agentMessage/delta", params: { delta } });
      send({ method: "item/completed", params: { item: { type: "agentMessage", text: "PONG" } } });
      send({ method: "turn/completed", params: { turn: { id: "t1", ...(turnError && { error: "failed" }) } } });
    });
  });
  t.after(async () => {
    client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return { client, calls, headers };
}

test("authenticated turns send desktop parameters and reuse the thread", async t => {
  const { client, calls, headers } = await backend(t);
  const deltas = [];
  assert.deepEqual(await client.chat({ model, prompt: "ping", onDelta: d => deltas.push(d) }), { text: "PONG" });
  assert.deepEqual(deltas, ["PO", "NG"]);
  await client.chat({ model, prompt: "again" });
  assert.equal(headers[0].authorization, "Bearer test-token");
  assert.equal(headers[0]["x-openai-product-sku"], "aeon");
  const starts = calls.filter(c => c.method === "thread/start");
  assert.equal(starts.length, 1);
  const start = starts[0].params;
  assert.equal(start.serviceName, "orbit_cca_desktop");
  assert.equal(start.threadStartKind, "aeon");
  assert.equal(start.mode, "durable");
  assert.equal(start.config.responsesapi_client_metadata.aeon_kind, "orbit");
  const add = calls.find(c => c.method === "turn/addUserMessage").params;
  assert.deepEqual(add.input, [{ type: "text", text: "ping" }]);
  assert.equal(add.summary, "auto");
  assert.equal(typeof add.messageThreadId, "string");
  assert.equal(typeof add.clientUserMessageId, "string");
});

test("turn failure rejects chat", async t => {
  const { client } = await backend(t, { turnError: true });
  await assert.rejects(client.chat({ model, prompt: "ping" }), /turn error: "failed"/);
});

test("invalid thread triggers one restart", async t => {
  const { client, calls } = await backend(t, { rejectFirst: true });
  assert.deepEqual(await client.chat({ model, prompt: "ping" }), { text: "PONG" });
  assert.deepEqual(calls.map(c => c.method), [
    "initialize", "thread/start", "turn/addUserMessage", "thread/start", "turn/addUserMessage",
  ]);
});

test("request adapters encode completed messages and chat deltas", async t => {
  const { client } = await backend(t);
  const messages = [{ role: "user", content: "ping" }];
  const run = (protocol, body) => executeOrbitRequest({ protocol, body, client });
  const chat = await (await run("chat", { messages })).json();
  assert.equal(chat.choices[0].message.content, "PONG");
  const stream = await run("chat", { messages, stream: true });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const sse = await stream.text();
  assert.match(sse, /"content":"PO"/);
  assert.ok(sse.trimEnd().endsWith("data: [DONE]"));
  const response = await (await run("responses", { input: "ping" })).json();
  assert.equal(response.output_text, "PONG");
  const anthropic = await (await run("anthropic", { messages })).json();
  assert.equal(anthropic.content[0].text, "PONG");
});

test("prompt conversion orders system instructions before user content", () => {
  const expected = "[system]\nBe brief\n\n[user]\nping";
  assert.equal(requestToPrompt("chat", { messages: [
    { role: "system", content: "Be brief" },
    { role: "user", content: [{ type: "image" }, { type: "text", text: "ping" }] },
  ] }), expected);
  assert.equal(requestToPrompt("responses", { instructions: "Be brief", input: "ping" }), expected);
  assert.equal(requestToPrompt("responses", { input: "ping" }), "ping");
});
