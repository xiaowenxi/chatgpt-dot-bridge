import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { orbitProxy } from "../lib/orbit-proxy.mjs";
import { OrbitSession } from "../lib/orbit-native-server.mjs";
import { WebSocketServer } from "ws";
import {
  OrbitClient, DEFAULT_ORBIT_MODEL as model, executeOrbitRequest, requestToPrompt,
} from "../lib/orbit-client.mjs";

test("Orbit respects environment proxy precedence, exclusions and invalid settings", () => {
  const url = "wss://api.example.com/";
  const env = { HTTP_PROXY: "http://a:8080", HTTPS_PROXY: "https://b:9443" };
  assert.equal(orbitProxy(url, {}), null);
  assert.equal(orbitProxy(url, env).host, "b:9443");
  assert.equal(orbitProxy(url, { http_proxy: env.HTTP_PROXY }).host, "a:8080");
  assert.equal(orbitProxy(url, { MAGPIE_HTTPS_PROXY: env.HTTPS_PROXY }).host, "b:9443");
  assert.equal(orbitProxy(url, { MAGPIE_all_proxy: "http://all", HTTP_PROXY: env.HTTP_PROXY }).host, "all");
  assert.equal(orbitProxy(url, { ALL_PROXY: "socks5://unused", MAGPIE_HTTP_PROXY: env.HTTP_PROXY }).host, "a:8080");
  assert.equal(orbitProxy(url, { ...env, MAGPIE_NO_PROXY: ".example.com" }), null);
  assert.equal(orbitProxy(url, { ...env, https_proxy: "http://lower" }).host, "lower");
  for (const no_proxy of ["*", "host,.example.com", "api.example.com:443", "*.example.com"]) {
    assert.equal(orbitProxy(url, { ...env, no_proxy }), null);
  }
  assert.ok(orbitProxy(url, { ...env, NO_PROXY: "api.example.com:80,.ample.com" }));
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.equal(orbitProxy("ws://" + host, env), null);
  assert.throws(() => orbitProxy(url, { HTTPS_PROXY: "socks://secret@host" }),
    error => error.message.includes("HTTPS_PROXY") && !error.message.includes("secret"));
});

test("both Orbit clients tunnel through CONNECT and surface proxy rejection without sending the token", async t => {
  const proxy = createServer();
  const requests = [];
  proxy.on("connect", (request, socket) => {
    requests.push([request.url, request.headers.authorization]);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(MAGPIE_)?(NO|ALL|HTTP|HTTPS)_PROXY$/i.test(name)) delete env[name];
  }
  env.MAGPIE_HTTPS_PROXY = "http://127.0.0.1:" + proxy.address().port;
  const original = process.env;
  process.env = env;
  t.after(() => { process.env = original; });
  const cred = { accessToken: "test-only" };
  const url = "wss://orbit-probe.invalid/";
  await assert.rejects(new OrbitClient(cred, { url }).connect(), /407/);
  await assert.rejects(new OrbitSession({ cred, wsUrl: url }).connect(), /407/);
  process.env.MAGPIE_NO_PROXY = "orbit-probe.invalid:443";
  assert.equal(orbitProxy(url), null);
  assert.deepEqual(requests, [["orbit-probe.invalid:443", undefined], ["orbit-probe.invalid:443", undefined]]);
});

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
