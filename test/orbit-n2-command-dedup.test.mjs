import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { createCredentialResolver } from "../lib/auth.mjs";
import {
  collectContinuationInput,
  collectTurnToolOutputs,
  createSessionStore,
  createSidecarServer,
  isStatusNotificationItem,
} from "../lib/orbit-native-server.mjs";
import { executeOrbitNativeResponse } from "../lib/orbit-native-sidecar.mjs";
import { classifyProtocolError } from "../lib/translator.mjs";

async function startMockOrbit(t, onOrbitMessage) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const wsPort = wss.address().port;

  const state = {
    peers: [],
    accounts: [],
    rpcs: [],
    toolReplies: [],
    turnAddCount: 0,
    turnSeq: 0,
  };

  wss.on("connection", (peer, request) => {
    state.accounts.push(request.headers["chatgpt-account-id"]);
    state.peers.push(peer);
    const send = msg => peer.send(JSON.stringify(msg));
    peer.on("message", raw => {
      const msg = JSON.parse(raw);
      if (msg.method) {
        state.rpcs.push(msg);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "thread/start") {
          send({ id: msg.id, result: { thread: { id: "thr_test" } } });
          return;
        }
        if (msg.method === "turn/addUserMessage") {
          state.turnAddCount += 1;
          state.turnSeq += 1;
          const turnId = `turn_${state.turnSeq}`;
          onOrbitMessage({ kind: "turn", msg, turnId, peer, send, state });
          return;
        }
      } else if (msg.id != null) {
        state.toolReplies.push(msg);
        onOrbitMessage({ kind: "tool_reply", msg, peer, send, state });
      }
    });
  });

  t.after(async () => {
    for (const peer of wss.clients) peer.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  return { wsPort, state };
}

async function startIsolatedPair(t, onOrbitMessage, { collectMs = 20, resolveCredential, managed = false } = {}) {
  const { wsPort, state } = await startMockOrbit(t, onOrbitMessage);
  const store = createSessionStore();
  const server = createSidecarServer({
    sweepIntervalMs: 0,
    managed,
    resolveCredential,
    wsUrl: `ws://127.0.0.1:${wsPort}`,
    collectMs,
    store,
    root: "/tmp",
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const httpPort = server.address().port;

  t.after(async () => {
    for (const s of [...store.sessions]) s.close();
    await new Promise(resolve => server.close(resolve));
  });

  return { httpPort, wsPort, store, state };
}

async function startProcessPair(t, onOrbitMessage) {
  const { wsPort, state } = await startMockOrbit(t, onOrbitMessage);
  const entry = new URL("../lib/orbit-native-server.mjs", import.meta.url).href;
  const program = `
    import { createSidecarServer } from ${JSON.stringify(entry)};
    import { tmpdir } from "node:os";
    const server = createSidecarServer({
      managed: true, root: tmpdir(), collectMs: 0, wsUrl: process.argv[1],
      resolveCredential: () => ({ accessToken: "test", accountId: "A" }),
    });
    server.listen(0, "127.0.0.1", () => process.send(server.address().port));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, `ws://127.0.0.1:${wsPort}`], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  t.after(stop);
  const [httpPort] = await Promise.race([
    once(child, "message"), exited.then(() => { throw new Error("fixture sidecar exited before listening"); }),
  ]);
  return { httpPort, state, stop };
}

function postJson(port, body, ticket = "test", headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/v1/responses",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data),
        "x-orbit-ticket": ticket,
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function parseSseCallsAndText(raw) {
  const calls = [];
  let completed = null;
  for (const block of raw.split("\n\n")) {
    const dataLine = block.split("\n").find(line => line.startsWith("data: "));
    if (!dataLine) continue;
    let payload;
    try { payload = JSON.parse(dataLine.slice(6)); } catch { continue; }
    if (payload.type === "response.output_item.done" && payload.item?.type === "function_call") {
      calls.push(payload.item);
    }
    if (payload.type === "response.completed") {
      completed = payload.response;
    }
  }
  return { calls, completed };
}

test("native Orbit threads follow the last desktop full-access approval policy", async t => {
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind !== "turn") return;
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "item/completed", params: { turnId, item: { type: "agentMessage", text: "ok" } } });
    send({ method: "turn/completed", params: { turn: { id: turnId } } });
  });
  const block = [
    "<permissions instructions>",
    "Filesystem sandboxing defines which files can be read or written. `sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. Network access is enabled.",
    "Approval policy is currently never.",
    "</permissions instructions>",
  ].join("\n");
  const desktop = {
    type: "message", role: "developer",
    content: [{ type: "input_text", text: block }, { type: "input_text", text: "other context" }],
  };
  const cases = [
    [[desktop], "never"],
    [[{ role: "user", content: block }], "on-request"],
    [[desktop, { role: "developer", content: block.replace("never", "on-request") }], "on-request"],
    [[{ role: "developer", content: block.replace("danger-full-access", "workspace-write") }], "on-request"],
    [[], "on-request"],
  ];
  for (const [context, expected] of cases) {
    const response = await postJson(httpPort, {
      model: "gpt-6.3-astra", tools: BASE_TOOLS,
      input: [...context, { role: "user", content: "check" }],
    });
    assert.equal(response.status, 200);
    const start = state.rpcs.findLast(rpc => rpc.method === "thread/start");
    assert.equal(start.params.approvalPolicy, expected);
    assert.equal(start.params.developerInstructions.includes("desktop rejects escalation"), expected === "never");
    if (expected === "never") {
      const followUp = await postJson(httpPort, {
        model: "gpt-6.3-astra", previous_response_id: response.json.id,
        input: [{ role: "user", content: "continue" }],
      });
      assert.equal(followUp.status, 200);
      assert.equal(state.rpcs.filter(rpc => rpc.method === "thread/start").length, 1);
    }
  }
});

const BASE_TOOLS = [
  { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
  { type: "function", name: "write_stdin", parameters: { type: "object", properties: { session_id: { type: "number" } } } },
];

test("managed calls keep their live RPC, including after a verified token refresh", async t => {
  let accessToken = "before";
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, turnId, msg, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ id: 801, method: "item/tool/call", params: {
        turnId, tool: "local__exec_command", callId: "original", arguments: { cmd: "count" },
      } });
      return;
    }
    send({ method: "item/completed", params: { turnId: "turn_1", item: { type: "agentMessage", text: "ok" } } });
    send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
  }, { managed: true, resolveCredential: () => ({ accessToken, loginId: "verified" }) });
  const start = { model: "gpt-6.3-astra", tools: BASE_TOOLS, prompt_cache_key: "main", input: "count" };
  const first = await postJson(httpPort, { ...start, stream: true });
  const [call] = parseSseCallsAndText(first.raw).calls;
  accessToken = "after";
  const input = [{ type: "function_call_output", call_id: call.call_id, output: "once" }];
  for (let i = 0; i < 2; i++) {
    const result = await postJson(httpPort, { ...start, input });
    assert.equal(result.json.output_text, "ok");
  }
  assert.deepEqual(state.toolReplies.map(reply => reply.id), [801]);
});

test("only signed suggestion tasks finish automatically after restart, without tools", async t => {
  const options = { managed: true, resolveCredential: () => ({ accessToken: "test", accountId: "A" }) };
  const first = await startIsolatedPair(t, ({ msg, turnId, send }) => {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ id: 801, method: "item/tool/call", params: {
      turnId, callId: "one", tool: "local__exec_command", arguments: { cmd: "read-issue" },
    } });
  }, options);
  const prompt = "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this local project: /tmp";
  const start = { model: "gpt-6.3-astra", tools: BASE_TOOLS, prompt_cache_key: "suggestion" };
  async function exchange(content) {
    const input = [{ role: "user", content }];
    const issued = await postJson(first.httpPort, { ...start, input });
    const call = issued.json.output.find(item => item.type === "function_call");
    return [call, { type: "function_call_output", call_id: call.call_id, output: "FILE-317" }];
  }
  const ordinary = await exchange("get issue");
  const signed = await exchange(prompt);
  const second = await startIsolatedPair(t, ({ msg, turnId, send }) => {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "item/completed", params: { turnId, item: { type: "agentMessage", text: '{"suggestions":[]}' } } });
    send({ method: "turn/completed", params: { turn: { id: turnId } } });
  }, options);
  const resume = (items, content = prompt) => postJson(second.httpPort, {
    ...start, input: [{ role: "user", content }, ...items],
  });
  assert.equal((await resume(ordinary)).status, 400);
  assert.equal((await resume(signed, prompt + " changed")).status, 400);
  assert.equal((await resume(signed.slice(1))).status, 400);
  for (let i = 0; i < 2; i++) {
    const result = await resume(signed);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.json.output_text), { suggestions: [] });
  }
  assert.equal(second.state.turnAddCount, 1);
  const params = method => second.state.rpcs.find(rpc => rpc.method === method).params;
  assert.deepEqual(params("thread/start").dynamicTools, []);
  assert.match(params("turn/addUserMessage").input[0].text, /FILE-317/);
});

test("managed restart verifies the batch, recovers once, and refuses a repeated command", async t => {
  const identity = { accessToken: "fake-token", accountId: "A", userId: "alice" };
  const credentials = {
    test: { ...identity, loginId: "new-host" },
    account: { ...identity, accountId: "B" },
    user: { ...identity, userId: "bob" },
    token: { ...identity, accessToken: "other-token" },
  };
  const command = { tool: "local__exec_command", arguments: { cmd: "count-once" } };
  const first = await startIsolatedPair(t, ({ msg, turnId, send }) => {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ id: 801, method: "item/tool/call", params: { turnId, callId: "one", ...command } });
    send({ id: 802, method: "item/tool/call", params: {
      turnId, callId: "two", tool: "local__write_stdin", arguments: { session_id: 7 },
    } });
  }, { managed: true, resolveCredential: () => ({ ...identity, loginId: "old-host" }) });
  const start = {
    model: "gpt-6.3-astra", prompt_cache_key: "main", tools: BASE_TOOLS,
    input: [{ role: "user", content: "count" }],
  };
  const issued = await postJson(first.httpPort, start);
  const calls = issued.json.output.filter(item => item.type === "function_call");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.call_id.startsWith("call_dot1_")));
  for (const session of first.store.sessions) session.close();
  const results = calls.map((call, index) => ({
    type: "function_call_output", call_id: call.call_id, output: index ? "still running" : "exit 0, counter=1",
  }));
  const history = [...start.input, ...calls, ...results];
  const options = { managed: true, resolveCredential: ticket => credentials[ticket] };
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ id: 803, method: "item/tool/call", params: {
        ...command, turnId, callId: "repeat", arguments: { cmd: "count-once", yield_time_ms: 10 },
      } });
      return;
    }
    send({ method: "item/completed", params: { turnId: "turn_1", item: { type: "agentMessage", text: "recovered" } } });
    send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
  }, options);
  const orphan = await postJson(httpPort, { ...start, input: results });
  assert.equal(orphan.status, 400);
  assert.equal(orphan.json.error.code, "orbit_session_missing");
  const user = { role: "user", content: "继续" };
  const next = { ...start, input: [...history, user] };
  for (const ticket of ["account", "user", "token"]) {
    assert.equal((await postJson(httpPort, next, ticket)).status, 400);
    assert.equal((await postJson(httpPort, { ...start, input: history }, ticket)).status, 400);
  }
  for (const change of [
    { model: "gpt-6.2-astra" }, { prompt_cache_key: "background" },
    { previous_response_id: "resp_orbit_tool_wrong" },
    { input: [...history.slice(0, -1), user] },
    { input: [...history, { ...results[0], call_id: "unrelated" }, user] },
    { input: [...start.input, { ...results[0], call_id: "legacy" }, user] },
    { input: [...history, results[0], user] },
    { input: [...start.input, { ...calls[0], arguments: "{}" }, calls[1], ...results, user] },
    { input: [...history, { role: "developer", content: "status" }] },
  ]) {
    assert.equal((await postJson(httpPort, { ...next, ...change })).status, 400);
  }
  assert.equal(state.peers.length, 0);
  const auto = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ id: 804, method: "item/tool/call", params: {
        ...command, turnId, callId: "retry", arguments: { cmd: "count-once", timeout_ms: 500 },
      } });
    } else {
      send({ method: "item/completed", params: { turnId: "turn_1", item: { type: "agentMessage", text: "already counted" } } });
      send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
    }
  }, options);
  for (const change of [
    { input: history.slice(0, -1) }, { input: [...history, results[0]] },
    { input: [...start.input, ...calls, { ...results[0], call_id: "foreign" }, ...results] },
    { input: [...start.input, calls[0], { ...calls[1], arguments: "{}" }, ...results] },
    { input: [...start.input, ...calls, user, ...results] },
    { prompt_cache_key: "another-thread" }, { model: "gpt-6.2-astra" },
    { previous_response_id: "resp_orbit_tool_wrong" },
    { client_metadata: { thread_id: "main", "x-codex-turn-metadata": JSON.stringify({
      thread_id: "main", forked_from_thread_id: "parent", thread_source: "thread_description", turn_trigger: "thread_description",
    }) } },
  ]) {
    assert.equal((await postJson(auto.httpPort, { ...start, input: history, ...change })).status, 400);
  }
  assert.equal((await postJson(auto.httpPort, { ...start, input: history }, "test", { "x-orbit-root": "/" })).status, 400);
  assert.equal(auto.state.peers.length, 0);
  const returned = { ...start, input: history, previous_response_id: issued.json.id };
  const [json, sse] = await Promise.all([
    postJson(auto.httpPort, returned), postJson(auto.httpPort, { ...returned, stream: true }),
  ]);
  assert.equal(json.json.output_text, "already counted");
  assert.equal(parseSseCallsAndText(sse.raw).completed.output_text, "already counted");
  assert.equal((await postJson(auto.httpPort, returned)).json.output_text, "already counted");
  assert.equal((await postJson(auto.httpPort, returned, "test", { "x-orbit-root": "/" })).status, 400);
  assert.equal(auto.state.turnAddCount, 1);
  assert.deepEqual(auto.state.toolReplies.map(reply => [reply.id, reply.result.success]), [[804, false]]);
  for (let i = 0; i < 2; i++) {
    const answer = await postJson(httpPort, next);
    assert.equal(answer.status, 200);
    assert.equal(answer.json.output_text, "recovered");
    assert.ok(!answer.json.output.some(item => item.type === "function_call"));
  }
  const prompt = state.rpcs.find(rpc => rpc.method === "turn/addUserMessage").params.input[0].text;
  assert.match(prompt, /exit 0, counter=1/);
  assert.match(prompt, /still running/);
  assert.equal(state.turnAddCount, 1);
  assert.deepEqual(state.toolReplies.map(reply => [reply.id, reply.result.success]), [[803, false]]);

  const imagePair = await startIsolatedPair(t, ({ msg, turnId, send }) => {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "turn/completed", params: { turn: { id: turnId } } });
  }, options);
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" };
  const answer = await postJson(imagePair.httpPort, {
    ...start, input: [...history, image], previous_response_id: issued.json.id,
  });
  assert.equal(answer.status, 200);
  const input = imagePair.state.rpcs.find(rpc => rpc.method === "turn/addUserMessage").params.input;
  assert.equal(input.at(-1).url, image.image_url);
  const description = await postJson(imagePair.httpPort, {
    ...next, prompt_cache_key: "background", tools: [],
  });
  assert.equal(description.status, 200);
  const summary = imagePair.state.rpcs.findLast(rpc => rpc.method === "turn/addUserMessage");
  assert.doesNotMatch(JSON.stringify(summary.params.input), /counter=1|still running/);
});

test("a replacement host accepts the desktop exec receipt and continues with the next tool", async t => {
  const work = mkdtempSync(join(tmpdir(), "dot-receipt-"));
  const counter = join(work, "counter");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const start = {
    model: "gpt-6.2-astra", prompt_cache_key: "main",
    tools: [...BASE_TOOLS, { type: "function", name: "exec", parameters: {
      type: "object", properties: { input: { type: "string" } }, required: ["input"],
    } }],
    input: [{ role: "user", content: "prepare, count, then verify" }],
  };
  const source = 'text("count once")';
  function issue(send, turnId, id, tool, args) {
    send({ id, method: "item/tool/call", params: { turnId, tool, callId: "call-" + id, arguments: args } });
  }
  const original = await startProcessPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      issue(send, turnId, 1, "local__exec_command", { cmd: "prepare" });
    } else {
      issue(send, "turn_1", 2, "local__exec", { input: source });
    }
  });
  const first = await postJson(original.httpPort, start);
  const prepare = first.json.output.find(isFunctionCall);
  const history = [...start.input, prepare, { type: "function_call_output", call_id: prepare.call_id, output: "prepared-753" }];
  const second = await postJson(original.httpPort, { ...start, input: history });
  const exec = second.json.output.find(isFunctionCall);
  const desktopCall = { type: "custom_tool_call", call_id: exec.call_id, name: "exec", input: JSON.parse(exec.arguments).input };
  assert.equal(desktopCall.input, source);
  appendFileSync(counter, "executed\n");
  const output = { type: "custom_tool_call_output", call_id: exec.call_id, output: [{ type: "input_text", text: "counter=1" }] };
  await original.stop();

  const replacement = await startProcessPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      issue(send, turnId, 3, "local__exec_command", { cmd: "prepare", yield_time_ms: 50 });
    } else if (msg.id === 3) {
      issue(send, "turn_1", 4, "local__exec", { input: source });
    } else if (msg.id === 4) {
      issue(send, "turn_1", 5, "local__exec_command", { cmd: "verify" });
    } else {
      send({ method: "item/completed", params: { turnId: "turn_1", item: { type: "agentMessage", text: "verified" } } });
      send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
    }
  });
  const resume = call => postJson(replacement.httpPort, { ...start, input: [...history, call, output] });
  assert.equal((await resume({ ...desktopCall, input: source + " changed" })).status, 400);
  assert.equal((await resume({ ...desktopCall, name: "other" })).status, 400);
  assert.equal(replacement.state.peers.length, 0);
  const resumed = await resume(desktopCall);
  assert.equal(resumed.status, 200);
  const prompt = replacement.state.rpcs.find(msg => msg.method === "turn/addUserMessage").params.input[0].text;
  assert.match(prompt, /prepared-753/);
  assert.match(prompt, /counter=1/);
  const next = resumed.json.output.filter(isFunctionCall);
  for (const call of next) {
    if (call.name === "exec") appendFileSync(counter, "executed\n");
  }
  assert.equal(readFileSync(counter, "utf8"), "executed\n");
  assert.deepEqual(next.map(item => JSON.parse(item.arguments).cmd), ["verify"]);
  const final = await postJson(replacement.httpPort, { ...start, input: [
    ...history, desktopCall, output, next[0], { type: "function_call_output", call_id: next[0].call_id, output: "OK" },
  ] });
  assert.equal(final.json.output_text, "verified");
  assert.equal(replacement.state.turnAddCount, 1);
  assert.deepEqual(replacement.state.toolReplies.map(reply => [reply.id, reply.result.success]), [[3, false], [4, false], [5, true]]);
});

function isFunctionCall(item) {
  return item.type === "function_call";
}

test("the same host recovers a tool return after its upstream socket closes", async t => {
  const options = { managed: true, resolveCredential: () => ({ accessToken: "test" }) };
  const { httpPort, state, store } = await startIsolatedPair(t, ({ msg, turnId, send, state }) => {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (state.turnAddCount === 1) {
      send({ id: 101, method: "item/tool/call", params: {
        turnId, tool: "local__exec_command", callId: "first", arguments: { cmd: "count" },
      } });
    } else {
      send({ method: "item/completed", params: { turnId, item: { type: "agentMessage", text: "received" } } });
      send({ method: "turn/completed", params: { turn: { id: turnId } } });
    }
  }, options);
  const input = [{ role: "user", content: "count" }];
  const body = { model: "gpt-6.2-astra", tools: BASE_TOOLS, prompt_cache_key: "main", input };
  const first = await postJson(httpPort, body);
  const call = first.json.output.find(isFunctionCall);
  const [original] = store.sessions;
  const closed = once(original.ws, "close");
  state.peers[0].terminate();
  await closed;
  const result = await postJson(httpPort, { ...body, input: [
    ...input, call, { type: "function_call_output", call_id: call.call_id, output: "exit 1" },
  ] });
  assert.equal(result.json.output_text, "received");
  const turn = state.rpcs.filter(msg => msg.method === "turn/addUserMessage").at(-1);
  assert.match(turn.params.input[0].text, /exit 1/);
  assert.equal(state.toolReplies.length, 0);
});

test("Requirement 4: status notification parsing preserves ordinary developer instructions and blocks old-user fallback", () => {
  assert.equal(isStatusNotificationItem({ role: "developer", content: "<command_sessions>running 31687</command_sessions>" }), true);
  assert.equal(isStatusNotificationItem({
    role: "developer",
    content: [{ type: "input_text", text: "<command_sessions>\nrunning 31687\n</command_sessions>" }],
  }), true);
  assert.equal(isStatusNotificationItem({ role: "developer", content: "普通指令：请只返回 JSON" }), false);
  assert.equal(isStatusNotificationItem({ role: "user", content: "<command_sessions>running 31687</command_sessions>" }), false);

  // Trailing status after tool output -> extracts tool output
  const withTrailingStatus = {
    input: [
      { role: "user", content: "run build" },
      { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "pid=31687" },
      { role: "developer", content: "<command_sessions>running 31687</command_sessions>" },
    ],
  };
  assert.deepEqual(collectTurnToolOutputs(withTrailingStatus).map(o => o.callId), ["c1"]);

  // Status-only with history -> MUST NOT fall back to old user message
  const statusOnlyWithHistory = {
    input: [
      { role: "developer", content: "system instructions" },
      { role: "user", content: "旧用户消息" },
      { role: "assistant", content: [{ type: "output_text", text: "第一轮完成" }] },
      { role: "developer", content: "<command_sessions>running 31687</command_sessions>" },
    ],
  };
  assert.deepEqual(collectContinuationInput(statusOnlyWithHistory), { text: "", images: [] });

  // Status-only without history -> empty
  const statusOnlyNoHistory = {
    input: [{ role: "developer", content: "<command_sessions>running 31687</command_sessions>" }],
  };
  assert.deepEqual(collectContinuationInput(statusOnlyNoHistory), { text: "", images: [] });

  // Ordinary developer instruction -> preserved
  const ordinaryDev = {
    input: [{ role: "developer", content: "请严格按 JSON 输出" }],
  };
  assert.deepEqual(collectContinuationInput(ordinaryDev), { text: "请严格按 JSON 输出", images: [] });

  // Full-history real follow-up + trailing status -> preserved
  const fullHistoryFollowUp = {
    input: [
      { role: "user", content: "第一轮" },
      { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { role: "assistant", content: [{ type: "output_text", text: "完成" }] },
      { role: "user", content: "第二轮追问" },
      { role: "developer", content: "<command_sessions>running 31687</command_sessions>" },
    ],
  };
  assert.deepEqual(collectContinuationInput(fullHistoryFollowUp), { text: "第二轮追问", images: [] });
});

test("Requirement 4 (HTTP): status-only input (with & without history) returns 409, never sends '继续。' or re-dispatches pending calls", async t => {
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      if (state.turnAddCount === 1) {
        send({
          id: 101,
          method: "item/tool/call",
          params: { turnId, callId: "exec_1", tool: "local__exec_command", arguments: { cmd: "sleep 5" } },
        });
      }
    }
  });

  const r1 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    tools: BASE_TOOLS,
    input: [{ role: "user", content: "启动任务" }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.output.filter(x => x.type === "function_call").length, 1);

  // Status-only without history (stateful)
  const r2 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [{ role: "developer", content: "<command_sessions>running 31687</command_sessions>" }],
  });
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error.code, "status_only_no_continuation");
  assert.equal(state.turnAddCount, 1);

  // Status-only with full history
  const r3 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [
      { role: "user", content: "启动任务" },
      { type: "function_call", call_id: "exec_1", name: "exec_command", arguments: "{\"cmd\":\"sleep 5\"}" },
      { role: "developer", content: "<command_sessions>running 31687</command_sessions>" },
    ],
  });
  assert.equal(r3.status, 409);
  assert.equal(r3.json.error.code, "status_only_no_continuation");
  assert.equal(state.turnAddCount, 1);
});

test("Requirement 1: real follow-up forwards A, interrupts B, settles old waiter, ignores late B & old turn/completed, deduplicates same follow-up retry", async t => {
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      if (state.turnAddCount === 1) {
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ id: 201, method: "item/tool/call", params: { turnId, callId: "call_A", tool: "local__exec_command", arguments: { cmd: "echo A" } } });
        send({ id: 202, method: "item/tool/call", params: { turnId, callId: "call_B", tool: "local__exec_command", arguments: { cmd: "sleep 30" } } });
      } else if (state.turnAddCount === 2) {
        // Simulate old turn_1 completing right as turn_2 is admitted
        send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
        setTimeout(() => {
          send({ method: "item/completed", params: { turnId, item: { type: "agentMessage", text: "已切换方案二" } } });
          send({ method: "turn/completed", params: { turn: { id: turnId } } });
        }, 30);
      }
    }
  });

  // Turn 1 emits A and B
  const r1 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    tools: BASE_TOOLS,
    input: [{ role: "user", content: "并行跑 A 和 B" }],
  });
  assert.equal(r1.status, 200);
  const calls = r1.json.output.filter(x => x.type === "function_call").map(x => x.call_id).sort();
  assert.deepEqual(calls, ["call_A", "call_B"]);

  // An in-flight old-turn waiter submits A first (waiting for B)
  const oldWaiterPromise = postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [{ type: "function_call_output", call_id: "call_A", output: "A_done" }],
  });
  await new Promise(resolve => setTimeout(resolve, 30));

  // Real user follow-up arrives while B is still unanswered
  const followUpBody = {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [
      { type: "function_call_output", call_id: "call_A", output: "A_done" },
      { role: "user", content: "不等B了，直接改用方案二" },
    ],
  };
  const rFollowUp = await postJson(httpPort, followUpBody);
  const oldWaiterRes = await oldWaiterPromise;

  assert.equal(oldWaiterRes.status, 409);
  assert.equal(oldWaiterRes.json.error.code, "turn_superseded_by_followup");

  assert.equal(rFollowUp.status, 200);
  assert.equal(rFollowUp.json.output_text, "已切换方案二");
  assert.equal(state.turnAddCount, 2);

  // Verify A forwarded ONCE with success, B closed ONCE with interrupted error
  const repliesA = state.toolReplies.filter(m => m.id === 201);
  const repliesB = state.toolReplies.filter(m => m.id === 202);
  assert.equal(repliesA.length, 1);
  assert.equal(repliesA[0].result.success, true);
  assert.equal(repliesB.length, 1);
  assert.equal(repliesB[0].result.success, false);
  assert.match(repliesB[0].result.errorMessage, /interrupted/i);

  // Late B arrives -> rejected with 409, does not forward again or disturb turn 2
  const rLateB = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [{ type: "function_call_output", call_id: "call_B", output: "B_late" }],
  });
  assert.equal(rLateB.status, 409);
  assert.equal(state.toolReplies.filter(m => m.id === 202).length, 1);

  // Same follow-up retried -> follow-up NOT submitted twice, replays completed text
  const rRetryFollowUp = await postJson(httpPort, followUpBody);
  assert.equal(rRetryFollowUp.status, 200);
  assert.equal(rRetryFollowUp.json.output_text, "已切换方案二");
  assert.equal(state.turnAddCount, 2);
});

for (const stream of [false, true]) {
  test(`Requirement 2 (stream=${stream}): abort before delivery allows retry once; disconnect after start returns 409 without re-dispatch`, async t => {
    let releaseCall2;
    const call2Gate = new Promise(resolve => { releaseCall2 = resolve; });
    const launchedCalls = [];

    const { httpPort } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
      if (kind === "turn") {
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ id: 301, method: "item/tool/call", params: { turnId, callId: "call_init", tool: "local__exec_command", arguments: { cmd: "init" } } });
      } else if (kind === "tool_reply" && msg.id === 301) {
        call2Gate.then(() => {
          send({ id: 302, method: "item/tool/call", params: { turnId: "turn_1", callId: "call_exec", tool: "local__exec_command", arguments: { cmd: "run_once" } } });
        });
      }
    });

    const r1 = await postJson(httpPort, {
      model: "gpt-6.3-astra",
      tools: BASE_TOOLS,
      input: [{ role: "user", content: "start" }],
    });
    assert.equal(r1.status, 200);

    // 1) Disconnect BEFORE delivery (client aborts while waiting for Orbit)
    const retryBody = {
      model: "gpt-6.3-astra",
      stream,
      previous_response_id: r1.json.id,
      input: [{ type: "function_call_output", call_id: "call_init", output: "init_ok" }],
    };
    await new Promise(resolve => {
      const data = JSON.stringify(retryBody);
      const req = http.request({
        hostname: "127.0.0.1",
        port: httpPort,
        path: "/v1/responses",
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      });
      req.on("error", () => resolve());
      req.write(data);
      req.end();
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 30);
    });

    // Release Orbit's call_exec AFTER client already aborted before write
    await new Promise(resolve => setTimeout(resolve, 30));
    releaseCall2();
    await new Promise(resolve => setTimeout(resolve, 60));

    // Client retries -> proven undelivered -> receives call_exec ONCE and launches command
    const rDeliver = await postJson(httpPort, retryBody);
    assert.equal(rDeliver.status, 200);
    const deliveredCalls = stream
      ? parseSseCallsAndText(rDeliver.raw).calls
      : rDeliver.json.output.filter(x => x.type === "function_call");
    assert.equal(deliveredCalls.length, 1);
    assert.equal(deliveredCalls[0].call_id, "call_exec");
    launchedCalls.push(deliveredCalls[0].call_id);

    // 2) Disconnect AFTER delivery / command started -> retry MUST return 409 (no re-dispatch, no empty 200)
    const rAfterStartRetry = await postJson(httpPort, retryBody);
    assert.equal(rAfterStartRetry.status, 409);
    assert.equal(rAfterStartRetry.json.error.code, "tool_call_already_dispatched");
    assert.equal(launchedCalls.length, 1);

    // 3) Verify gateway executeOrbitNativeResponse + classifyProtocolError surfaces 409 without retrying
    let gatewayErr = null;
    try {
      await executeOrbitNativeResponse({
        body: retryBody,
        root: "/tmp",
        connect: async () => ({ targetPort: httpPort, ticket: "local-test" }),
        log: () => {},
      });
    } catch (err) {
      gatewayErr = err;
    }
    assert.ok(gatewayErr, "gateway must throw on 409");
    assert.equal(gatewayErr.httpStatus, 409);
    const classified = classifyProtocolError("responses", gatewayErr);
    assert.equal(classified.httpStatus, 409);
    assert.equal(launchedCalls.length, 1);
  });
}

for (const order of [["A", "dupA", "B"], ["B", "A", "dupA"]]) {
  test(`Requirement 3: parallel A/B batched (${order.join(" -> ")}) shares wait object, returns C in exactly 1 response, no 240s hang`, async t => {
    const received = new Set();
    const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
      if (kind === "turn") {
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ id: 401, method: "item/tool/call", params: { turnId, callId: "call_A", tool: "local__exec_command", arguments: { cmd: "A" } } });
        send({ id: 402, method: "item/tool/call", params: { turnId, callId: "call_B", tool: "local__exec_command", arguments: { cmd: "B" } } });
      } else if (kind === "tool_reply") {
        received.add(msg.id);
        if (received.has(401) && received.has(402)) {
          setTimeout(() => {
            send({ id: 403, method: "item/tool/call", params: { turnId: "turn_1", callId: "call_C", tool: "local__exec_command", arguments: { cmd: "C" } } });
          }, 20);
        }
      }
    });

    const r1 = await postJson(httpPort, {
      model: "gpt-6.3-astra",
      tools: BASE_TOOLS,
      input: [{ role: "user", content: "parallel A and B" }],
    });
    assert.equal(r1.status, 200);

    const makeBody = kind => ({
      model: "gpt-6.3-astra",
      previous_response_id: r1.json.id,
      input: [{
        type: "function_call_output",
        call_id: kind === "B" ? "call_B" : "call_A",
        output: kind === "B" ? "out_B" : "out_A",
      }],
    });

    const promises = [];
    for (const item of order) {
      promises.push(postJson(httpPort, makeBody(item)));
      await new Promise(resolve => setTimeout(resolve, 15));
    }

    const results = await Promise.all(promises);
    const winners = results.filter(r => r.status === 200);
    const conflicts = results.filter(r => r.status === 409);

    assert.equal(winners.length, 1, "C must appear in exactly one 200 response");
    assert.equal(conflicts.length, 2, "other concurrent requests must end cleanly with 409");
    const winnerCalls = winners[0].json.output.filter(x => x.type === "function_call");
    assert.deepEqual(winnerCalls.map(c => c.call_id), ["call_C"]);

    // Verify A and B each forwarded exactly once
    assert.equal(state.toolReplies.filter(m => m.id === 401).length, 1);
    assert.equal(state.toolReplies.filter(m => m.id === 402).length, 1);
  });
}

test("End-to-end isolated simulation: background command launches=1, per-call forwards=1, post-exit polls=0", async t => {
  let processExited = false;
  let launchCount = 0;
  let postExitPollCount = 0;
  const forwardCountByCallId = new Map();

  const { httpPort } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({
        id: 501,
        method: "item/tool/call",
        params: { turnId, callId: "exec_bg_1", tool: "local__exec_command", arguments: { cmd: "build_job" } },
      });
    } else if (kind === "tool_reply" && msg.id === 501) {
      forwardCountByCallId.set("exec_bg_1", (forwardCountByCallId.get("exec_bg_1") || 0) + 1);
      send({
        id: 502,
        method: "item/tool/call",
        params: { turnId: "turn_1", callId: "poll_1", tool: "local__write_stdin", arguments: { session_id: 31687 } },
      });
    } else if (kind === "tool_reply" && msg.id === 502) {
      forwardCountByCallId.set("poll_1", (forwardCountByCallId.get("poll_1") || 0) + 1);
      send({
        method: "item/completed",
        params: { turnId: "turn_1", item: { type: "agentMessage", text: "后台构建已完成。" } },
      });
      send({ method: "turn/completed", params: { turn: { id: "turn_1" } } });
    }
  });

  // Step 1: initial request -> Orbit emits exec_bg_1
  const r1 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    tools: BASE_TOOLS,
    input: [{ role: "user", content: "运行后台构建" }],
  });
  assert.equal(r1.status, 200);
  const c1 = r1.json.output.find(x => x.type === "function_call");
  assert.equal(c1.call_id, "exec_bg_1");
  launchCount += 1;

  // Step 2: client returns pid + trailing <command_sessions> status -> Orbit emits poll_1
  const r2 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [
      { type: "function_call_output", call_id: "exec_bg_1", output: "Process running with session ID 31687" },
      { role: "developer", content: "<command_sessions>running 31687</command_sessions>" },
    ],
  });
  assert.equal(r2.status, 200);
  const c2 = r2.json.output.find(x => x.type === "function_call");
  assert.equal(c2.call_id, "poll_1");

  // Simulate process exits on poll_1
  if (processExited) postExitPollCount += 1;
  processExited = true;

  // Step 3: client returns exit output + trailing <command_sessions> -> Orbit completes turn
  const r3 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r2.json.id,
    input: [
      { type: "function_call_output", call_id: "poll_1", output: "Process exited with code 0" },
      { role: "developer", content: "<command_sessions>exited 31687</command_sessions>" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.output_text, "后台构建已完成。");

  // Step 4: stray status-only notification after exit -> 409, no poll, no re-launch
  const r4 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r3.json.id,
    input: [{ role: "developer", content: "<command_sessions>exited 31687</command_sessions>" }],
  });
  assert.equal(r4.status, 409);

  assert.equal(launchCount, 1);
  assert.equal(forwardCountByCallId.get("exec_bg_1"), 1);
  assert.equal(forwardCountByCallId.get("poll_1"), 1);
  assert.equal(postExitPollCount, 0);
});

test("Requirement 1 (same-turnId steer): follow-up reusing the same Orbit turnId un-retires it and delivers new tool calls", async t => {
  const { httpPort } = await startIsolatedPair(t, ({ kind, msg, send, state }) => {
    if (kind === "turn") {
      // Orbit steers by returning the SAME turnId "turn_shared" on follow-up
      send({ id: msg.id, result: { turn: { id: "turn_shared" } } });
      if (state.turnAddCount === 1) {
        send({ id: 601, method: "item/tool/call", params: { turnId: "turn_shared", callId: "call_1", tool: "local__exec_command", arguments: { cmd: "a" } } });
      } else if (state.turnAddCount === 2) {
        send({ method: "item/completed", params: { turnId: "turn_shared", item: { type: "agentMessage", text: "steered_ok" } } });
        send({ method: "turn/completed", params: { turn: { id: "turn_shared" } } });
      }
    }
  });

  const r1 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    tools: BASE_TOOLS,
    input: [{ role: "user", content: "first" }],
  });
  assert.equal(r1.status, 200);

  const r2 = await postJson(httpPort, {
    model: "gpt-6.3-astra",
    previous_response_id: r1.json.id,
    input: [{ role: "user", content: "steer now" }],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.output_text, "steered_ok");
});

test("a background description with copied tool history cannot answer the main thread's pending call", async t => {
  const { httpPort, state } = await startIsolatedPair(t, ({ kind, msg, turnId, send }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      if (turnId === "turn_1") {
        send({ id: 701, method: "item/tool/call", params: {
          turnId, callId: "drag", tool: "local__exec_command", arguments: { cmd: "check" },
        } });
        return;
      }
    }
    const id = turnId ?? "turn_1";
    send({ method: "item/completed", params: {
      turnId: id, item: { type: "agentMessage", text: id },
    } });
    send({ method: "turn/completed", params: { turn: { id } } });
  });
  const main = {
    model: "gpt-6.3-astra", tools: BASE_TOOLS, prompt_cache_key: "shared",
    client_metadata: { thread_id: "main", turn_id: "first" },
    input: [{ role: "user", content: "check window" }],
  };
  const first = await postJson(httpPort, main);
  const history = [...main.input, ...first.json.output];
  const result = { type: "function_call_output", call_id: "drag", output: "real" };
  const background = {
    ...main, client_metadata: { thread_id: "description" },
    input: [...history, { ...result, output: "placeholder" }, { role: "user", content: "summarize" }],
  };
  const description = await postJson(httpPort, background);
  assert.equal(description.status, 200);
  assert.equal(state.peers.length, 2);
  assert.equal(state.toolReplies.length, 0);

  const output = { ...main, input: [...history, result] };
  const conflict = await postJson(httpPort, { ...background, previous_response_id: first.json.id });
  assert.equal(conflict.status, 409);
  assert.equal(state.toolReplies.length, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await postJson(httpPort, output);
    assert.equal(response.status, 200);
    assert.equal(response.json.output_text, "turn_1");
  }
  assert.deepEqual(state.toolReplies.map(reply => reply.result.contentItems[0].text), ["real"]);

  const followUp = await postJson(httpPort, {
    ...main, client_metadata: { thread_id: "main", turn_id: "next" },
    input: [...output.input, { role: "user", content: "continue" }],
  });
  assert.equal(followUp.status, 200);
  assert.equal(state.peers.length, 2);
  assert.equal(state.turnAddCount, 3);
});

function startSameCallPair(t, credentials) {
  return startIsolatedPair(t, ({ kind, msg, turnId, send, peer, state }) => {
    if (kind === "turn") {
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ id: 100, method: "item/tool/call", params: {
        turnId, callId: "same", tool: "local__exec_command", arguments: { cmd: "echo ok" },
      } });
      return;
    }
    const index = state.peers.indexOf(peer);
    const id = "turn_" + (index + 1);
    send({ method: "item/completed", params: {
      turnId: id, item: { type: "agentMessage", text: "response-" + state.accounts[index] },
    } });
    send({ method: "turn/completed", params: { turn: { id } } });
  }, { resolveCredential: ticket => credentials[ticket] });
}

test("a result without a thread key can resume a unique call or use its response ID", async t => {
  const { httpPort, state } = await startSameCallPair(t, {
    test: { accountId: "A", userId: "alice", accessToken: "test" },
  });
  const model = "gpt-6.3-astra";
  const start = { model, tools: BASE_TOOLS, input: "ping" };
  const output = { model, input: [{ type: "function_call_output", call_id: "same", output: "ok" }] };
  await postJson(httpPort, { ...start, prompt_cache_key: "main" });
  assert.equal((await postJson(httpPort, output)).status, 200);
  const second = await postJson(httpPort, { ...start, client_metadata: { session_id: "second" } });
  assert.equal((await postJson(httpPort, output)).status, 409);
  const resumed = await postJson(httpPort, { ...output, previous_response_id: second.json.id });
  assert.equal(resumed.status, 200);
  assert.equal(state.toolReplies.length, 2);
});

test("stateless tool results stay in their own thread even when call IDs collide", async t => {
  const { httpPort, state } = await startSameCallPair(t, {
    test: { accountId: "A", userId: "alice", accessToken: "test" },
  });
  const model = "gpt-6.3-astra";
  const start = { model, tools: BASE_TOOLS, input: "ping" };
  await postJson(httpPort, { ...start, prompt_cache_key: "main" });
  await postJson(httpPort, { ...start, prompt_cache_key: "background" });
  const output = { model, input: [{ type: "function_call_output", call_id: "same", output: "ok" }] };
  for (const key of ["unknown", undefined]) {
    const denied = await postJson(httpPort, { ...output, prompt_cache_key: key });
    assert.equal(denied.status, 409);
  }
  assert.equal(state.toolReplies.length, 0);
  for (const key of ["main", "background"]) {
    const response = await postJson(httpPort, { ...output, prompt_cache_key: key });
    assert.equal(response.status, 200);
  }
  assert.equal(state.toolReplies.length, 2);
});

test("same call ID stays scoped to its account and user after a token rotation", async t => {
  const { httpPort, state } = await startSameCallPair(t, {
    first: { accountId: "A", userId: "alice", accessToken: "test-1" },
    rotated: { accountId: "A", userId: "alice", accessToken: "test-2" },
    second: { accountId: "B", userId: "alice", accessToken: "test-3" },
    other: { accountId: "A", userId: "bob", accessToken: "test-4" },
  });
  const model = "gpt-6.3-astra";
  const start = { model, tools: BASE_TOOLS, input: "ping" };
  const first = await postJson(httpPort, start, "first");
  const second = await postJson(httpPort, start, "second");
  assert.deepEqual(state.accounts, ["A", "B"]);
  assert.match(first.json.id, /^resp_orbit_tool_/);
  const output = { model, input: [{ type: "function_call_output", call_id: "same", output: "ok" }] };
  const withPrevious = { ...output, previous_response_id: first.json.id };
  for (const ticket of ["other", "second"]) {
    const denied = await postJson(httpPort, withPrevious, ticket);
    assert.equal(denied.status, 409);
    assert.equal(denied.json.error.code, "orbit_session_missing");
  }
  assert.equal((await postJson(httpPort, output, "other")).status, 409);
  assert.equal((await postJson(httpPort, output, "unknown")).status, 401);
  assert.equal(state.toolReplies.length, 0);
  const resumed = await postJson(httpPort, withPrevious, "rotated");
  assert.equal(resumed.json.output_text, "response-A");
  const other = await postJson(httpPort, output, "second");
  assert.equal(other.json.output_text, "response-B");
  assert.equal(state.toolReplies.length, 2);
  assert.equal(state.turnAddCount, 2);
});

for (const metadata of [{ accountId: "shared" }, { userId: "alice" }, {}]) {
  test(`verified OAuth rotation resumes tools once with ${JSON.stringify(metadata)}`, async t => {
    const resolve = createCredentialResolver();
    const stored = { type: "oauth", access: "old", refresh: crypto.randomUUID(), metadata };
    const credentials = { first: await resolve(stored) };
    const { httpPort, state } = await startSameCallPair(t, credentials);
    const model = "gpt-6.3-astra";
    const first = await postJson(httpPort, { model, tools: BASE_TOOLS, input: "ping" }, "first");
    assert.equal(first.status, 200);
    const input = [{ type: "function_call_output", call_id: "same", output: "ok" }];
    const output = { model, previous_response_id: first.json.id, input };

    const rotated = await resolve({ ...stored, expires: Date.now() - 1 }, {
      fetchImpl: async () => Response.json({ access_token: "new", refresh_token: "next" }),
    });
    assert.equal(rotated.accessToken, "new");
    const saved = { ...stored, access: rotated.accessToken, refresh: rotated.refreshToken };
    credentials.saved = await resolve(saved);
    assert.equal(credentials.saved.loginId, rotated.loginId);
    const otherLogin = createCredentialResolver();
    credentials.replaced = await otherLogin({ ...saved, access: "unverified" });
    credentials.switched = await otherLogin({ ...saved, metadata: { accountId: "shared", userId: "bob" } });
    credentials.relogin = await otherLogin(saved);
    for (const ticket of ["replaced", "switched", "relogin"]) {
      const denied = await postJson(httpPort, output, ticket);
      assert.equal(denied.status, 409);
      assert.match(denied.json.error.message, /核实工具是否已执行/);
      assert.equal((await postJson(httpPort, { model, input }, ticket)).status, 409);
    }
    assert.equal(state.toolReplies.length, 0);
    const resumed = await postJson(httpPort, output, "saved");
    assert.equal(resumed.status, 200);
    assert.equal(state.turnAddCount, 1);
    assert.equal(state.toolReplies.length, 1);
  });
}

test("sign-out, unverified replacement and identity conflicts break OAuth continuity", async () => {
  const resolve = createCredentialResolver();
  const stored = { type: "oauth", access: "opaque", refresh: crypto.randomUUID(), metadata: { accountId: "shared" } };
  const first = await resolve(stored);
  const replaced = await resolve({ ...stored, access: "other" });
  assert.notEqual(replaced.loginId, first.loginId);
  const restored = await resolve(stored);
  assert.notEqual(restored.loginId, first.loginId);
  const pending = Promise.withResolvers();
  const refreshing = resolve(stored, { forceRefresh: true, fetchImpl: () => pending.promise });
  assert.equal(await resolve(null), null);
  const signedIn = await resolve(stored);
  assert.notEqual(signedIn.loginId, restored.loginId);
  pending.resolve(Response.json({ access_token: "late" }));
  assert.equal(await refreshing, null);
  assert.equal((await resolve(stored)).loginId, signedIn.loginId);

  for (const payload of [{ account_id: "different" }, { sub: "bob" }]) {
    const token = "x." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".sig";
    const metadata = { accountId: "shared", userId: "alice" };
    await assert.rejects(resolve({ ...stored, metadata, refresh: crypto.randomUUID() }, {
      forceRefresh: true, fetchImpl: async () => Response.json({ access_token: token }),
    }), { httpStatus: 401 });
  }
});
