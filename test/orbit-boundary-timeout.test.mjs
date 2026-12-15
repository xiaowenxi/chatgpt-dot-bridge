import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { createSessionStore, createSidecarServer, OrbitSession } from "../lib/orbit-native-server.mjs";

function setup(t, { first = 60, idle = 20, total = 90, collectMs = 0 } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const limits = {
    ORBIT_BOUNDARY_FIRST_EVENT_MS: first,
    ORBIT_BOUNDARY_IDLE_MS: idle,
    ORBIT_BOUNDARY_TOTAL_MS: total,
  };
  for (const [key, value] of Object.entries(limits)) {
    const previous = process.env[key];
    process.env[key] = String(value);
    t.after(() => {
      if (previous == null) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const logs = [];
  t.mock.method(process.stderr, "write", line => {
    const match = String(line).match(/ boundary_wait (.+)/);
    if (match) logs.push(JSON.parse(match[1]));
    return true;
  });
  const session = new OrbitSession({
    specs: [], meta: new Map(), requestId: "request", model: "gpt-6.3-astra",
    store: createSessionStore(), collectMs,
  });
  session.ws = { readyState: 1, send() {} };
  session.threadId = "thread";
  session.turnId = "turn";
  const step = session.resetTurnWait();
  const send = (method, params, id) => session.onMessage(JSON.stringify({ method, params, id }));
  const delta = (text, extra = {}) => send("item/agentMessage/delta", { turnId: "turn", delta: text, ...extra });
  const finish = () => send("turn/completed", { turn: { id: "turn" } });
  return { session, step, logs, send, delta, finish, tick: ms => t.mock.timers.tick(ms) };
}

function expectTimeout(promise, reason) {
  return assert.rejects(promise, {
    message: new RegExp(`^Orbit response timed out.*${reason}`),
    reason,
  });
}

test("active deltas keep a step alive across multiple idle deadlines", async t => {
  const { session, step, delta, send, finish, tick, logs } = setup(t);
  const waiting = session.waitForBoundary();
  tick(5);
  delta("private");
  for (let i = 0; i < 4; i++) {
    tick(15);
    send("item/reasoning/summaryTextDelta", { turnId: "turn", summaryIndex: 0, delta: "x" });
  }
  tick(10);
  finish();
  const result = await waiting;
  assert.equal(result.text, "private");
  assert.deepEqual(result.reasoning, ["xxxx"]);
  assert.equal(step.timer, null);
  assert.deepEqual(logs, [{
    requestId: "request", waitSeq: 1, turnId: "turn", outcome: "boundary", reason: null,
    startedAt: 1000, firstEventAt: 1005, lastEventAt: 1065, eventCount: 5, waitedMs: 75,
  }]);
});

test("the first event may take longer than the idle limit", async t => {
  const { session, step, tick, delta, finish } = setup(t);
  const waiting = session.waitForBoundary();
  tick(55);
  delta("ok");
  tick(10);
  finish();
  assert.equal((await waiting).text, "ok");
  assert.equal(step.firstEventAt, 1055);
});

test("first-event timeout starts at step creation and retires the turn", async t => {
  const { session, step, tick, delta, send, finish, logs } = setup(t);
  tick(30);
  const waiting = expectTimeout(session.waitForBoundary(), "first_event");
  tick(29);
  assert.equal(step.boundaryDone, false);
  tick(1);
  await waiting;
  assert.equal(session.retiredTurnIds.has("turn"), true);
  assert.equal(step.timer, null);
  delta("late");
  delta("untagged", { turnId: undefined });
  send("item/tool/call", { turnId: "turn", callId: "late", tool: "read" }, 7);
  finish();
  assert.equal(step.textBuffer, "");
  assert.equal(step.turnDone, false);
  assert.equal(step.calls.length, 0);
  assert.deepEqual(logs, [{
    requestId: "request", waitSeq: 1, turnId: "turn", outcome: "timeout", reason: "first_event",
    startedAt: 1000, firstEventAt: null, lastEventAt: null, eventCount: 0, waitedMs: 60,
  }]);
});

test("the first delta shortens the timer and silence expires at the last idle deadline", async t => {
  const { session, step, tick, delta, logs } = setup(t);
  const waiting = expectTimeout(session.waitForBoundary(), "idle");
  tick(1);
  delta("a");
  tick(10);
  delta("b");
  tick(19);
  assert.equal(step.boundaryDone, false);
  tick(1);
  await waiting;
  assert.equal(logs[0].waitedMs, 31);
  assert.equal(logs[0].reason, "idle");
});

test("continuous events cannot extend the total deadline", async t => {
  const { session, step, tick, delta, logs } = setup(t);
  const waiting = expectTimeout(session.waitForBoundary(), "total");
  for (let i = 0; i < 8; i++) {
    tick(10);
    delta("a");
  }
  assert.equal(step.boundaryDone, false);
  tick(10);
  await waiting;
  assert.equal(logs[0].waitedMs, 90);
  assert.equal(logs[0].eventCount, 8);
});

test("empty deltas, repeated notifications, errors and stale events cannot renew the wait", async t => {
  const { session, step, tick, delta, send } = setup(t);
  session.retiredTurnIds.add("old");
  const waiting = expectTimeout(session.waitForBoundary(), "idle");
  const part = { turnId: "turn", summaryIndex: 0 };
  send("item/reasoning/summaryPartAdded", part);
  delta("ok", { eventId: "evt" });
  tick(15);
  delta("");
  send("item/reasoning/summaryTextDelta", { ...part, delta: "" });
  send("item/reasoning/summaryPartAdded", part);
  send("item/completed", { turnId: "turn", item: { type: "agentMessage", text: "ok" } });
  delta("ok", { eventId: "evt" });
  delta("late", { turnId: "old" });
  delta("unknown", { turnId: "other" });
  delta("unknown", { turnId: undefined });
  delta("other thread", { threadId: "other" });
  send("error", { turnId: "turn" });
  assert.equal(step.eventCount, 2);
  assert.equal(step.lastEventAt, 1000);
  tick(5);
  await waiting;
});

test("completed items renew the wait only when they supply new content", async t => {
  const { session, step, tick, send, finish } = setup(t);
  const waiting = session.waitForBoundary();
  const message = { turnId: "turn", item: { type: "agentMessage", text: "answer" } };
  const reasoning = { turnId: "turn", item: { type: "reasoning", summary: ["summary"] } };
  send("item/completed", message);
  tick(15);
  send("item/completed", reasoning);
  tick(15);
  send("item/completed", reasoning);
  send("item/completed", message);
  assert.equal(step.lastEventAt, 1015);
  assert.equal(step.eventCount, 2);
  finish();
  assert.deepEqual((await waiting).reasoning, ["summary"]);
});

test("untagged deltas require an item identified in this step, even within one turn", async t => {
  const { session, send, delta, tick, finish } = setup(t);
  send("item/started", { turnId: "turn", item: { id: "previous" } });
  send("item/tool/call", { turnId: "turn", callId: "c", tool: "read" }, 3);
  await session.waitForBoundary();
  const step = await session.continueWithOutputs([{ callId: "c", output: "ok" }]);
  const waiting = session.waitForBoundary(step);
  tick(25);
  delta("old", { turnId: undefined, itemId: "previous" });
  delta("old", { itemId: "previous" });
  send("item/started", { turnId: "turn", item: { id: "current" } });
  assert.equal(step.eventCount, 0);
  delta("current", { turnId: undefined, itemId: "current" });
  assert.equal(step.firstEventAt, 1025);
  finish();
  await waiting;
});

test("duplicate tool outputs share the timer, total deadline and timeout on replay", async t => {
  const { session, send, delta, tick, logs } = setup(t, { total: 45 });
  send("item/tool/call", { turnId: "turn", callId: "c", tool: "read" }, 4);
  await session.waitForBoundary();
  const outputs = [{ callId: "c", output: "ok" }];
  const step = await session.continueWithOutputs(outputs);
  tick(15);
  delta("a");
  const first = expectTimeout(session.waitForBoundary(step, "one"), "total");
  tick(15);
  delta("b");
  const duplicate = await session.continueWithOutputs(outputs);
  assert.equal(duplicate, step);
  const timer = step.timer;
  const second = expectTimeout(session.waitForBoundary(duplicate, "two"), "total");
  assert.equal(step.timer, timer);
  tick(15);
  await Promise.all([first, second]);
  await expectTimeout(session.waitForBoundary(await session.continueWithOutputs(outputs), "retry"), "total");
  assert.deepEqual(logs.slice(1).map(log => log.requestId), ["one", "two", "retry"]);
  for (const log of logs.slice(1)) {
    assert.equal(log.waitedMs, 45);
    assert.equal(log.eventCount, 2);
    assert.equal(log.turnId, "turn");
  }
});

test("a new admission can reuse a retired turn ID and superseding clears its timer", async t => {
  const { session, tick, delta, logs } = setup(t);
  const waiting = expectTimeout(session.waitForBoundary(), "first_event");
  tick(60);
  await waiting;
  const admission = session.addMessage({ prompt: "next" });
  delta("late");
  session.onMessage(JSON.stringify({ id: session.seq, result: { turn: { id: "turn" } } }));
  delta("accepted");
  const step = await admission;
  assert.equal(session.retiredTurnIds.has("turn"), false);
  assert.equal(step.textBuffer, "accepted");
  assert.equal(step.eventCount, 1);
  const next = session.waitForBoundary(step);
  session.supersedeCurrentStep();
  await assert.rejects(next, { status: 409, code: "turn_superseded_by_followup" });
  assert.equal(step.timer, null);
  assert.equal(logs.at(-1).outcome, "superseded");
});

test("tool collection after the first call is outside all three deadlines", async t => {
  const { session, step, tick, send, logs } = setup(t, { collectMs: 100 });
  const waiting = session.waitForBoundary();
  tick(10);
  send("item/tool/call", { turnId: "turn", callId: "first", tool: "read" }, 1);
  await Promise.resolve();
  assert.equal(step.timer, null);
  tick(85);
  send("item/tool/call", { turnId: "turn", callId: "second", tool: "read" }, 2);
  tick(15);
  assert.equal((await waiting).calls.length, 2);
  assert.equal(logs[0].waitedMs, 10);
});

test("invalid limits fall back to the default milliseconds", async t => {
  const { session, step, tick, delta } = setup(t, { first: "5ms", idle: 0, total: -1 });
  assert.equal(step.totalMs, 900000);
  const waiting = expectTimeout(session.waitForBoundary(), "idle");
  tick(599999);
  delta("ok");
  tick(239999);
  assert.equal(step.boundaryDone, false);
  tick(1);
  await waiting;
});

test("an overdue delta cannot revive a step before the timer callback runs", async t => {
  const { session, step, delta } = setup(t);
  const waiting = expectTimeout(session.waitForBoundary(), "idle");
  delta("on time");
  t.mock.timers.setTime(step.startedAt + 21);
  delta("too late");
  await waiting;
  assert.equal(step.eventCount, 1);
  assert.equal(step.textBuffer, "on time");
  assert.equal(step.timer, null);
});

test("a follow-up retry can time out while Orbit is still assigning its turn ID", async t => {
  const { session, tick, delta } = setup(t);
  const input = { prompt: "follow-up", followUpKey: "same" };
  const admission = session.continueWithFollowUp(input);
  const step = await session.continueWithFollowUp(input);
  const waiting = expectTimeout(session.waitForBoundary(step), "first_event");
  tick(60);
  await waiting;
  session.onMessage(JSON.stringify({ id: session.seq, result: { turn: { id: "late" } } }));
  assert.equal(await admission, step);
  assert.equal(session.retiredTurnIds.has("late"), true);
  delta("late", { turnId: "late" });
  assert.equal(step.textBuffer, "");
  await expectTimeout(session.waitForBoundary(step), "first_event");
});

function setTestEnv(t, entries) {
  for (const [key, value] of Object.entries(entries)) {
    const previous = process.env[key];
    process.env[key] = String(value);
    t.after(() => {
      if (previous == null) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

function parseSse(rawText) {
  let keepaliveCount = 0;
  const events = [];
  for (const frame of rawText.split("\n\n")) {
    if (!frame) continue;
    if (frame === ": keepalive") {
      keepaliveCount += 1;
      continue;
    }
    let event = null;
    const dataLines = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
    }
    if (event && dataLines.length > 0) {
      events.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return { keepaliveCount, events };
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

function openSseRequest(port, body, headers = {}) {
  const payload = JSON.stringify(body);
  let rawText = "";
  let statusCode = null;
  let responseHeaders = null;
  let abortedByClient = false;
  const chunkWaiters = [];
  const headersDeferred = Promise.withResolvers();
  const doneDeferred = Promise.withResolvers();
  headersDeferred.promise.catch(() => {});
  doneDeferred.promise.catch(() => {});

  const checkWaiters = () => {
    for (let i = chunkWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = chunkWaiters[i];
      if (waiter.predicate(rawText)) {
        chunkWaiters.splice(i, 1);
        waiter.resolve(rawText);
      }
    }
  };

  const req = http.request({
    host: "127.0.0.1",
    port,
    path: "/v1/responses",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      ...headers,
    },
  }, res => {
    statusCode = res.statusCode;
    responseHeaders = res.headers;
    headersDeferred.resolve({ statusCode, headers: responseHeaders });
    res.setEncoding("utf8");
    res.on("data", chunk => {
      rawText += chunk;
      checkWaiters();
    });
    res.on("end", () => {
      doneDeferred.resolve({ statusCode, headers: responseHeaders, rawText });
    });
    res.on("error", err => {
      if (abortedByClient) doneDeferred.resolve({ statusCode, headers: responseHeaders, rawText });
      else doneDeferred.reject(err);
    });
  });

  req.on("error", err => {
    if (abortedByClient) {
      headersDeferred.resolve({ statusCode, headers: responseHeaders });
      doneDeferred.resolve({ statusCode, headers: responseHeaders, rawText });
    } else {
      headersDeferred.reject(err);
      doneDeferred.reject(err);
    }
  });

  req.end(payload);

  return {
    req,
    headersPromise: headersDeferred.promise,
    done: doneDeferred.promise,
    hasHeaders: () => statusCode !== null,
    getRawText: () => rawText,
    waitForChunk(predicate, timeoutMs = 3000) {
      if (predicate(rawText)) return Promise.resolve(rawText);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = chunkWaiters.indexOf(entry);
          if (idx >= 0) chunkWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for chunk. Received: ${JSON.stringify(rawText)}`));
        }, timeoutMs);
        const entry = {
          predicate,
          resolve: text => {
            clearTimeout(timer);
            resolve(text);
          },
        };
        chunkWaiters.push(entry);
      });
    },
    abort() {
      abortedByClient = true;
      req.destroy();
    },
  };
}

async function setupSidecar(t, { managed = false, env = {}, onTurn = null } = {}) {
  setTestEnv(t, {
    ORBIT_SSE_HEADER_DELAY_MS: 30,
    ORBIT_SSE_KEEPALIVE_MS: 15,
    ...env,
  });

  const stderrLines = [];
  t.mock.method(process.stderr, "write", chunk => {
    stderrLines.push(String(chunk));
    return true;
  });

  const counts = { initialize: 0, threadStart: 0, addUserMessage: 0 };
  const turns = [];
  const turnWaiters = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise(resolve => wss.once("listening", resolve));

  wss.on("connection", ws => {
    let threadId = null;
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.method === "initialize") {
        counts.initialize += 1;
        ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }));
        return;
      }
      if (msg.method === "thread/start") {
        counts.threadStart += 1;
        threadId = `thread_${counts.threadStart}`;
        ws.send(JSON.stringify({ id: msg.id, result: { thread: { id: threadId } } }));
        return;
      }
      if (msg.method === "turn/addUserMessage") {
        counts.addUserMessage += 1;
        const turnId = `turn_${counts.addUserMessage}`;
        ws.send(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }));
        const turnCtx = {
          ws,
          threadId,
          turnId,
          index: turns.length,
          send(method, params, id) {
            ws.send(JSON.stringify({ method, params, ...(id !== undefined ? { id } : {}) }));
          },
          delta(text) {
            ws.send(JSON.stringify({
              method: "item/agentMessage/delta",
              params: { threadId, turnId, delta: text },
            }));
          },
          complete(error = null) {
            ws.send(JSON.stringify({
              method: "turn/completed",
              params: { threadId, turn: { id: turnId, ...(error ? { error } : {}) } },
            }));
          },
          toolCall(callId, tool, args = {}, rpcId = 100 + counts.addUserMessage) {
            ws.send(JSON.stringify({
              id: rpcId,
              method: "item/tool/call",
              params: { threadId, turnId, callId, tool, arguments: args },
            }));
          },
        };
        turns.push(turnCtx);
        for (let i = turnWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = turnWaiters[i];
          if (turns.length > waiter.index) {
            turnWaiters.splice(i, 1);
            waiter.resolve(turns[waiter.index]);
          }
        }
        onTurn?.(turnCtx);
      }
    });
  });

  const store = createSessionStore();
  const wsPort = wss.address().port;
  const server = createSidecarServer({
    managed,
    sweepIntervalMs: 0,
    wsUrl: `ws://127.0.0.1:${wsPort}`,
    collectMs: 0,
    store,
    root: process.cwd(),
    resolveCredential: managed
      ? () => ({ accessToken: "test-token", accountId: "acct-1", userId: "user-1" })
      : undefined,
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  t.after(async () => {
    for (const session of [...store.sessions]) {
      try {
        session.close();
      } catch {}
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
    await new Promise(resolve => wss.close(() => resolve()));
  });

  function waitForTurn(index = 0, timeoutMs = 3000) {
    if (turns.length > index) return Promise.resolve(turns[index]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = turnWaiters.indexOf(entry);
        if (idx >= 0) turnWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for turn #${index}`));
      }, timeoutMs);
      const entry = {
        index,
        resolve: turn => {
          clearTimeout(timer);
          resolve(turn);
        },
      };
      turnWaiters.push(entry);
    });
  }

  return { port, store, counts, turns, stderrLines, waitForTurn };
}

test("fast streaming request within header delay sends no keepalive and keeps custom headers", async t => {
  const { port } = await setupSidecar(t, {
    onTurn(turn) {
      turn.delta("fast reply");
      turn.complete();
    },
  });

  const req = openSseRequest(port, {
    model: "gpt-6.3-astra",
    stream: true,
    reasoning: { effort: "high" },
    input: "quick hello",
  });
  const result = await req.done;
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers["content-type"], "text/event-stream");
  assert.equal(result.headers["x-orbit-session-effort"], "high");
  assert.equal(result.headers["x-orbit-tool-count"], "0");
  const parsed = parseSse(result.rawText);
  assert.equal(parsed.keepaliveCount, 0);
  assert.equal(parsed.events[0].event, "response.created");
  assert.equal(parsed.events.at(-1).event, "response.completed");
  assert.equal(parsed.events.at(-1).data.response.output_text, "fast reply");
});

test("slow streaming request sends delayed SSE headers and keepalives for text and managed tool calls", async t => {
  await t.test("plain text response", async st => {
    const { port, waitForTurn, stderrLines } = await setupSidecar(st);
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: true,
      reasoning: { effort: "high" },
      input: "slow text",
    });
    const turn = await waitForTurn(0);
    const head = await req.headersPromise;
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-type"], "text/event-stream");
    assert.equal(head.headers["x-orbit-session-effort"], "high");

    await req.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 2);
    assert.equal(req.getRawText().includes("response.created"), false);

    turn.delta("delayed text");
    turn.complete();
    const result = await req.done;
    const parsed = parseSse(result.rawText);
    assert.ok(parsed.keepaliveCount >= 2);
    assert.equal(parsed.events[0].event, "response.created");
    assert.equal(parsed.events.at(-1).event, "response.completed");
    assert.equal(parsed.events[0].data.response.id, parsed.events.at(-1).data.response.id);
    assert.equal(parsed.events.at(-1).data.response.output_text, "delayed text");
    assert.equal(stderrLines.some(line => line.includes("ERR_HTTP_HEADERS_SENT")), false);
  });

  await t.test("managed tool call with issueBatch responseId replacement", async st => {
    const { port, waitForTurn, stderrLines } = await setupSidecar(st, { managed: true });
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: true,
      prompt_cache_key: "managed-thread-keepalive",
      input: "call tool slowly",
      tools: [{
        type: "function",
        name: "read_file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      }],
    });
    const turn = await waitForTurn(0);
    const head = await req.headersPromise;
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-type"], "text/event-stream");
    assert.equal(head.headers["x-orbit-session-effort"], "medium");

    await req.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 2);
    assert.equal(req.getRawText().includes("response.created"), false);

    turn.toolCall("orig_call_1", "read_file", { path: "README.md" }, 101);
    const result = await req.done;
    const parsed = parseSse(result.rawText);
    assert.ok(parsed.keepaliveCount >= 2);
    assert.equal(parsed.events[0].event, "response.created");
    assert.equal(parsed.events.at(-1).event, "response.completed");
    const createdId = parsed.events[0].data.response.id;
    const completed = parsed.events.at(-1).data.response;
    assert.equal(createdId, completed.id);
    assert.match(createdId, /^resp_orbit_tool_[a-f0-9]{20}$/);
    assert.equal(completed.output.length, 1);
    assert.match(completed.output[0].call_id, /^call_dot1_/);
    assert.equal(completed.output[0].name, "read_file");
    assert.equal(stderrLines.some(line => line.includes("ERR_HTTP_HEADERS_SENT")), false);
  });
});

test("non-streaming slow request sends no keepalive and returns JSON on success or timeout", async t => {
  await t.test("delayed JSON completion", async st => {
    const { port, waitForTurn } = await setupSidecar(st);
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: false,
      input: "slow json",
    });
    const turn = await waitForTurn(0);
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(req.hasHeaders(), false);
    turn.delta("json ok");
    turn.complete();
    const result = await req.done;
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-type"], "application/json");
    assert.equal(result.rawText.includes(": keepalive"), false);
    assert.equal(JSON.parse(result.rawText).output_text, "json ok");
  });

  await t.test("timeout returns HTTP 500 JSON", async st => {
    const { port } = await setupSidecar(st, {
      env: {
        ORBIT_BOUNDARY_FIRST_EVENT_MS: 60,
        ORBIT_BOUNDARY_IDLE_MS: 60,
        ORBIT_BOUNDARY_TOTAL_MS: 100,
      },
    });
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: false,
      input: "timeout json",
    });
    const result = await req.done;
    assert.equal(result.statusCode, 500);
    assert.equal(result.headers["content-type"], "application/json");
    assert.equal(result.rawText.includes(": keepalive"), false);
    assert.match(JSON.parse(result.rawText).error.message, /Orbit response timed out: first_event/);
  });
});

test("streaming request emits response.created and response.failed after headers are sent", async t => {
  await t.test("boundary timeout after keepalive", async st => {
    const { port } = await setupSidecar(st, {
      env: {
        ORBIT_BOUNDARY_FIRST_EVENT_MS: 80,
        ORBIT_BOUNDARY_IDLE_MS: 80,
        ORBIT_BOUNDARY_TOTAL_MS: 120,
      },
    });
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: true,
      input: "timeout sse",
    });
    const result = await req.done;
    assert.equal(result.statusCode, 200);
    const parsed = parseSse(result.rawText);
    assert.ok(parsed.keepaliveCount >= 1);
    assert.deepEqual(parsed.events.map(e => e.event), ["response.created", "response.failed"]);
    const created = parsed.events[0].data.response;
    const failed = parsed.events[1].data.response;
    assert.equal(created.id, failed.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error.code, "orbit_timeout_first_event");
    assert.match(failed.error.message, /Orbit response timed out: first_event/);
  });

  await t.test("turnError after keepalive", async st => {
    const { port, waitForTurn } = await setupSidecar(st);
    const req = openSseRequest(port, {
      model: "gpt-6.3-astra",
      stream: true,
      input: "turn error sse",
    });
    const turn = await waitForTurn(0);
    await req.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 1);
    turn.complete({ message: "upstream boom" });
    const result = await req.done;
    assert.equal(result.statusCode, 200);
    const parsed = parseSse(result.rawText);
    assert.ok(parsed.keepaliveCount >= 1);
    assert.deepEqual(parsed.events.map(e => e.event), ["response.created", "response.failed"]);
    const failed = parsed.events[1].data.response;
    assert.equal(failed.status, "failed");
    assert.equal(failed.error.code, "server_error");
    assert.match(failed.error.message, /upstream boom/);
  });
});

test("retrying an aborted initial request reattaches to the same step until delivered", async t => {
  const { port, counts, waitForTurn } = await setupSidecar(t);
  const initialBody = {
    model: "gpt-6.3-astra",
    stream: true,
    instructions: "be helpful",
    input: "analyze big file",
  };

  const req1 = openSseRequest(port, initialBody);
  const turn1 = await waitForTurn(0);
  await req1.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 1);
  req1.abort();

  const req2 = openSseRequest(port, initialBody);
  await req2.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 1);
  assert.equal(counts.threadStart, 1);
  assert.equal(counts.addUserMessage, 1);

  turn1.delta("final answer");
  turn1.complete();
  const res2 = await req2.done;
  assert.equal(res2.statusCode, 200);
  const parsed2 = parseSse(res2.rawText);
  assert.ok(parsed2.keepaliveCount >= 1);
  assert.equal(parsed2.events.at(-1).event, "response.completed");
  assert.equal(parsed2.events.at(-1).data.response.output_text, "final answer");
  assert.equal(counts.threadStart, 1);
  assert.equal(counts.addUserMessage, 1);

  const req3 = openSseRequest(port, initialBody);
  const turn2 = await waitForTurn(1);
  assert.equal(counts.threadStart, 2);
  assert.equal(counts.addUserMessage, 2);
  turn2.delta("second session");
  turn2.complete();
  const res3 = await req3.done;
  assert.equal(res3.statusCode, 200);
  const parsed3 = parseSse(res3.rawText);
  assert.equal(parsed3.events.at(-1).data.response.output_text, "second session");
});

test("concurrent streaming requests on one step hold single SSE header owner and promote on abort", async t => {
  const toolBody = {
    model: "gpt-6.3-astra",
    stream: true,
    input: "run concurrent tool",
    tools: [{
      type: "function",
      name: "read_file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    }],
  };

  await t.test("first stays alive and claims tool call while second gets 409 JSON", async st => {
    const { port, store, counts, waitForTurn } = await setupSidecar(st);
    const req1 = openSseRequest(port, toolBody);
    const turn = await waitForTurn(0);
    const req2 = openSseRequest(port, toolBody);

    await waitUntil(() => {
      const [session] = store.sessions;
      return session?.currentStep?.streamWaiters?.size === 2;
    });
    const bothWaitingAt = Date.now();
    await req1.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 2);
    await waitUntil(() => Date.now() - bothWaitingAt >= 50);

    assert.equal(req1.hasHeaders(), true);
    assert.equal(req2.hasHeaders(), false);
    assert.equal(counts.threadStart, 1);
    assert.equal(counts.addUserMessage, 1);

    turn.toolCall("call_concurrent_1", "read_file", { path: "x.txt" }, 201);
    const [res1, res2] = await Promise.all([req1.done, req2.done]);
    assert.equal(res1.statusCode, 200);
    const parsed1 = parseSse(res1.rawText);
    assert.ok(parsed1.keepaliveCount >= 2);
    assert.equal(parsed1.events.at(-1).event, "response.completed");
    assert.equal(parsed1.events.at(-1).data.response.output[0].call_id, "call_concurrent_1");

    assert.equal(res2.statusCode, 409);
    assert.equal(res2.headers["content-type"], "application/json");
    assert.equal(JSON.parse(res2.rawText).error.code, "tool_call_already_dispatched");
  });

  await t.test("first aborts mid-wait and second is promoted to streamHolder", async st => {
    const { port, store, counts, waitForTurn } = await setupSidecar(st);
    const req1 = openSseRequest(port, toolBody);
    const turn = await waitForTurn(0);
    const req2 = openSseRequest(port, toolBody);

    await waitUntil(() => {
      const [session] = store.sessions;
      return session?.currentStep?.streamWaiters?.size === 2;
    });
    await req1.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 1);
    assert.equal(req2.hasHeaders(), false);

    req1.abort();
    await req2.waitForChunk(text => (text.match(/: keepalive\n\n/g) || []).length >= 1);
    assert.equal(req2.hasHeaders(), true);
    assert.equal(counts.threadStart, 1);
    assert.equal(counts.addUserMessage, 1);

    turn.toolCall("call_promoted_1", "read_file", { path: "y.txt" }, 202);
    const res2 = await req2.done;
    assert.equal(res2.statusCode, 200);
    const parsed2 = parseSse(res2.rawText);
    assert.ok(parsed2.keepaliveCount >= 1);
    assert.equal(parsed2.events.at(-1).event, "response.completed");
    assert.equal(parsed2.events.at(-1).data.response.output[0].call_id, "call_promoted_1");
  });
});
