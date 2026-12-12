import test from "node:test";
import assert from "node:assert/strict";
import { OrbitSession } from "../experiments/native-tools/server.mjs";

function createSession() {
  const sent = [];
  const session = new OrbitSession({
    specs: [],
    meta: new Map(),
    instructions: "",
    requestId: "t",
    root: "/tmp",
    model: "gpt-6.2-astra",
    effort: "medium",
    catalogText: "",
    routerMode: false,
  });
  session.ws = {
    readyState: 1,
    send(text) {
      sent.push(JSON.parse(text));
    },
    close() {},
  };
  return { session, sent };
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("(a) duplicate tool output after turn/completed replays boundary idempotently without resending", async () => {
  const { session, sent } = createSession();
  session.turnId = "t1";
  session.resetTurnWait();
  session.onMessage(JSON.stringify({
    id: 7,
    method: "item/tool/call",
    params: { tool: "get_weather", callId: "c1", arguments: { city: "x" }, turnId: "t1" },
  }));

  const toolBoundary = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(toolBoundary.calls.length, 1);
  assert.equal(toolBoundary.calls[0].callId, "c1");
  assert.equal(toolBoundary.calls[0].answered, false);

  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  assert.equal(toolBoundary.calls[0].answered, true);

  session.onMessage(JSON.stringify({
    method: "item/completed",
    params: { turnId: "t1", item: { type: "agentMessage", text: "晴" } },
  }));
  session.onMessage(JSON.stringify({
    method: "turn/completed",
    params: { turn: { id: "t1" } },
  }));

  const firstDone = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(firstDone.text, "晴");
  assert.equal(firstDone.done, true);

  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  const replay = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(replay.text, "晴");
  assert.equal(replay.done, true);
  assert.equal(sent.filter(msg => msg.id === 7).length, 1);
});

test("(b) duplicate tool output before turn/completed shares in-flight boundary for both waiters", async () => {
  const { session, sent } = createSession();
  session.turnId = "t1";
  session.resetTurnWait();
  session.onMessage(JSON.stringify({
    id: 7,
    method: "item/tool/call",
    params: { tool: "get_weather", callId: "c1", arguments: { city: "x" }, turnId: "t1" },
  }));

  await withTimeout(session.waitForBoundary(), 1000);
  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  const wait1 = withTimeout(session.waitForBoundary(), 1000);

  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  const wait2 = withTimeout(session.waitForBoundary(), 1000);

  session.onMessage(JSON.stringify({
    method: "item/completed",
    params: { turnId: "t1", item: { type: "agentMessage", text: "晴" } },
  }));
  session.onMessage(JSON.stringify({
    method: "turn/completed",
    params: { turn: { id: "t1" } },
  }));

  const [res1, res2] = await Promise.all([wait1, wait2]);
  assert.equal(res1.text, "晴");
  assert.equal(res1.done, true);
  assert.equal(res2.text, "晴");
  assert.equal(res2.done, true);
  assert.equal(sent.filter(msg => msg.id === 7).length, 1);
});

test("(c) mixed duplicate and fresh outputs forward only fresh calls and unknown callId still throws", async () => {
  const { session, sent } = createSession();
  session.turnId = "t1";
  session.resetTurnWait();
  session.onMessage(JSON.stringify({
    id: 7,
    method: "item/tool/call",
    params: { tool: "get_weather", callId: "c1", arguments: { city: "x" }, turnId: "t1" },
  }));
  session.onMessage(JSON.stringify({
    id: 8,
    method: "item/tool/call",
    params: { tool: "get_weather", callId: "c2", arguments: { city: "y" }, turnId: "t1" },
  }));

  await withTimeout(session.waitForBoundary(), 1000);
  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  await session.continueWithOutputs([
    { callId: "c1", output: "26C" },
    { callId: "c2", output: "20C" },
  ]);

  assert.equal(sent.filter(msg => msg.id === 7).length, 1);
  assert.equal(sent.filter(msg => msg.id === 8).length, 1);

  session.onMessage(JSON.stringify({
    method: "item/completed",
    params: { turnId: "t1", item: { type: "agentMessage", text: "晴" } },
  }));
  session.onMessage(JSON.stringify({
    method: "turn/completed",
    params: { turn: { id: "t1" } },
  }));

  const res = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(res.text, "晴");
  assert.equal(res.done, true);

  await assert.rejects(
    () => session.continueWithOutputs([{ callId: "unknown", output: "x" }]),
    /no matching pending tool call/,
  );
});

test("(d) duplicate tool output after the session moved on fails fast instead of replaying another turn", async () => {
  const { session, sent } = createSession();
  session.turnId = "t1";
  session.resetTurnWait();
  session.onMessage(JSON.stringify({
    id: 7,
    method: "item/tool/call",
    params: { tool: "get_weather", callId: "c1", arguments: { city: "x" }, turnId: "t1" },
  }));
  await withTimeout(session.waitForBoundary(), 1000);
  await session.continueWithOutputs([{ callId: "c1", output: "26C" }]);
  session.onMessage(JSON.stringify({ method: "turn/completed", params: { turn: { id: "t1" } } }));
  await withTimeout(session.waitForBoundary(), 1000);

  session.resetTurnWait();
  await assert.rejects(
    () => session.continueWithOutputs([{ callId: "c1", output: "26C" }]),
    /already submitted and session has moved on/,
  );
  assert.equal(sent.filter(msg => msg.id === 7).length, 1);
});
