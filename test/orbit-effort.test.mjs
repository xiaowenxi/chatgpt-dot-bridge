import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import { OrbitClient, executeOrbitRequest, resolveOrbitEffort } from "../lib/orbit-client.mjs";

const model = "gpt-6.2-astra";

async function createFixture(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const url = `ws://127.0.0.1:${server.address().port}`;
  const cred = { accessToken: "test-token", accountId: "test-account" };
  const client = new OrbitClient(cred, { url });
  t.after(async () => {
    client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });

  const received = new Map();
  server.on("connection", socket => {
    const send = message => socket.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
    socket.on("message", data => {
      const { id, method, params } = JSON.parse(data.toString());
      received.set(method, params);
      if (method === "initialize") {
        send({ id, result: {} });
      } else if (method === "thread/start") {
        send({ id, result: { thread: { id: "thr" } } });
      } else if (method === "turn/addUserMessage") {
        send({ id, result: { turn: { id: "t1" } } });
        send({
          method: "item/completed",
          params: {
            threadId: "thr",
            turnId: "t1",
            item: { id: "msg", type: "agentMessage", text: "OK" },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: "thr", turn: { id: "t1" } },
        });
      }
    });
  });
  return { client, received };
}

function assertMediumEffort(received) {
  assert.equal(received.get("thread/start")?.config?.model_reasoning_effort, "medium");
  assert.equal(received.get("turn/addUserMessage")?.effort, "medium");
}

test("OrbitClient defaults to medium effort on the thread and turn", async t => {
  const { client, received } = await createFixture(t);
  await client.chat({ model, text: "hi" });
  assertMediumEffort(received);
});

test("executeOrbitRequest uses medium effort on a fresh thread and turn", async t => {
  const { client, received } = await createFixture(t);
  await executeOrbitRequest({
    protocol: "chat",
    body: { model, messages: [{ role: "user", content: "hi" }] },
    client,
  });
  assertMediumEffort(received);
});

test("resolveOrbitEffort normalizes the option and falls back to the environment or default", t => {
  const key = "CHATGPT_DOT_ORBIT_EFFORT";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });

  delete process.env[key];
  assert.equal(resolveOrbitEffort(undefined), "medium");
  process.env[key] = "low";
  assert.equal(resolveOrbitEffort("HIGH"), "high");
  assert.equal(resolveOrbitEffort(undefined), "low");
  assert.equal(resolveOrbitEffort("  High  "), "high");
  process.env[key] = "  LOW  ";
  assert.equal(resolveOrbitEffort("  "), "low");
  process.env[key] = "  ";
  assert.equal(resolveOrbitEffort(undefined), "medium");
});
