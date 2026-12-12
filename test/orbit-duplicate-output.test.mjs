import test from "node:test";
import assert from "node:assert/strict";
import {
  OrbitSession,
  collectContinuationInput,
  collectToolOutputs,
  collectTurnToolOutputs,
  findSession,
} from "../lib/orbit-native-server.mjs";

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

test("(e) stateless full-history follow-up user turn after completed tool calls routes to continue_user instead of stale continue_tools", () => {
  const fullHistoryBody = {
    model: "gpt-6.3-astra",
    previous_response_id: null,
    input: [
      { role: "developer", content: "system instructions and AGENTS.md" },
      { role: "user", content: [{ type: "input_text", text: "第一轮：查目录" }] },
      { type: "function_call", call_id: "exec_old_1", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "exec_old_1", output: "file1.txt" },
      { type: "function_call", call_id: "exec_new_2", name: "apply_patch", arguments: "{}" },
      { type: "function_call_output", call_id: "exec_new_2", output: "patched" },
      { role: "assistant", content: [{ type: "output_text", text: "第一轮已完成修改。" }] },
      { role: "user", content: [{ type: "input_text", text: "第二轮：继续检查刚才的修改" }] },
    ],
  };

  const allOutputs = collectToolOutputs(fullHistoryBody);
  const turnOutputs = collectTurnToolOutputs(fullHistoryBody);
  assert.equal(allOutputs.length, 2);
  assert.deepEqual(turnOutputs, []);

  const olderSession = { model: "gpt-6.3-astra", id: "old" };
  const newerSession = { model: "gpt-6.3-astra", id: "new" };
  const byCall = new Map([
    ["exec_old_1", { session: olderSession, call: { callId: "exec_old_1" } }],
    ["exec_new_2", { session: newerSession, call: { callId: "exec_new_2" } }],
  ]);
  assert.equal(findSession(fullHistoryBody, allOutputs, "gpt-6.3-astra", { byResponse: new Map(), byCall }), newerSession);

  const contInput = collectContinuationInput(fullHistoryBody);
  assert.equal(contInput.text, "第二轮：继续检查刚才的修改");
});

test("(f) stateless full-history tool retry with earlier answered steps and current-step duplicate replays idempotently", async () => {
  const { session, sent } = createSession();
  session.turnId = "t1";

  session.resetTurnWait();
  session.onMessage(JSON.stringify({
    id: 11,
    method: "item/tool/call",
    params: { tool: "exec_command", callId: "step1", arguments: {}, turnId: "t1" },
  }));
  await withTimeout(session.waitForBoundary(), 1000);
  await session.continueWithOutputs([{ callId: "step1", output: "out1" }]);

  session.onMessage(JSON.stringify({
    id: 12,
    method: "item/tool/call",
    params: { tool: "exec_command", callId: "step2", arguments: {}, turnId: "t1" },
  }));
  await withTimeout(session.waitForBoundary(), 1000);
  await session.continueWithOutputs([
    { callId: "step1", output: "out1" },
    { callId: "step2", output: "out2" },
  ]);

  session.onMessage(JSON.stringify({
    method: "item/completed",
    params: { turnId: "t1", item: { type: "agentMessage", text: "全部完成" } },
  }));
  session.onMessage(JSON.stringify({
    method: "turn/completed",
    params: { turn: { id: "t1" } },
  }));
  const first = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(first.text, "全部完成");

  // Retry of step2 carrying full history [step1, step2] must replay instead of throwing stale error
  await session.continueWithOutputs([
    { callId: "step1", output: "out1" },
    { callId: "step2", output: "out2" },
  ]);
  const replayed = await withTimeout(session.waitForBoundary(), 1000);
  assert.equal(replayed.text, "全部完成");
  assert.equal(sent.filter(msg => msg.id === 11).length, 1);
  assert.equal(sent.filter(msg => msg.id === 12).length, 1);
});
