import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { once } from "node:events"

import { DEFAULT_MODELS, ORBIT_NATIVE_MODELS, RPC_METHODS } from "../lib/constants.mjs"
import { ORBIT_NATIVE_MODEL, orbitNativeRequestInfo } from "../lib/orbit-native-sidecar.mjs"
import { createDotGateway } from "../server.mjs"
import { CodexAeonPlugin } from "../index.mjs"
import { collectInput, findSession } from "../lib/orbit-native-server.mjs"

function makeFakeJwt() {
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url")
  return [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_test", chatgpt_plan_type: "plus" },
      "https://api.openai.com/profile": { email: "test@example.com" },
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    "sig",
  ].join(".")
}

function makeMockAsbFetch() {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method })

    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({
        serviceTier: { null: {} },
        thread: {
          id: `thread-legacy-${calls.length}`,
          threadSource: body.request.threadSource,
          model: body.request.model,
        },
      })
    }

    if (body.method === RPC_METHODS.ATTACH) {
      const enc = new TextEncoder()
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: body.request.threadId, turn: { id: "turn-1" } } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "msg-1", delta: "OK" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: body.request.threadId, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED", durationMs: "10" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const frame of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(frame)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: "turn-1", status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    return Response.json({ ok: true })
  }
  return { fetchImpl, calls }
}

async function startTestGateway(t, { orbitMode, orbitLegacyFallback } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-multimodel-"))
  const statePath = path.join(dir, "state.json")
  const { fetchImpl, calls } = makeMockAsbFetch()
  const gw = createDotGateway({
    port: 0,
    host: "127.0.0.1",
    statePath,
    fetchImpl,
    orbitMode,
    orbitLegacyFallback,
  })
  const jwt = makeFakeJwt()
  gw.store.update({
    upstreamAuth: {
      accessToken: jwt,
      accountId: "acct_test",
      email: "test@example.com",
      plan: "plus",
      expires: Date.now() + 3600_000,
      source: "manual",
    },
  })
  gw.server.listen(0, "127.0.0.1")
  await once(gw.server, "listening")
  const port = gw.server.address().port
  const callerKey = gw.store.get().accounts[0].key
  t.after(async () => {
    await new Promise((resolve) => gw.server.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { baseUrl: `http://127.0.0.1:${port}`, callerKey, calls, store: gw.store }
}

test("ORBIT_NATIVE_MODELS and DEFAULT_MODELS include gpt-6.3-astra first", () => {
  assert.equal(DEFAULT_MODELS[0].id, "gpt-6.3-astra")
  assert.equal(ORBIT_NATIVE_MODEL, "gpt-6.3-astra")
  assert.equal(ORBIT_NATIVE_MODELS.length, 9)
})

test("orbitNativeRequestInfo enables allowlisted models, disables others, and parses effort", () => {
  for (const model of ["gpt-6.3-astra", "codex-aeon/GPT-6.2-Sol", "gpt-6.2-astra", "gpt-5.6-luna"]) {
    const info = orbitNativeRequestInfo({
      model,
      tools: [{ type: "function", name: "lookup" }],
      reasoning: { effort: "high" },
    })
    assert.equal(info.enabled, true)
    assert.equal(info.model, model.split("/").pop().toLowerCase())
    assert.equal(info.effort, "high")
    assert.equal(info.hasTools, true)
  }

  const outOfList = orbitNativeRequestInfo({
    model: "codex-aeon/gpt-5.4",
    tools: [{ type: "function", name: "lookup" }],
  })
  assert.equal(outOfList.enabled, false)
  assert.equal(outOfList.model, "gpt-5.4")
  assert.equal(outOfList.effort, "medium")

  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra", reasoning: { effort: "low" } }).effort, "low")
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra", reasoning: { effort: "xhigh" } }).effort, "xhigh")
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra", reasoning: { effort: "max" } }).effort, "max")
  const expected = process.env.CHATGPT_DOT_ORBIT_EXTENDED_EFFORT === "1" ? "ultra" : "max"
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra", reasoning: { effort: "ultra" } }).effort, expected)
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra" }).effort, "medium")
})

test("gateway routing: Orbit on + Chat with tools blocks on fallback=false, falls back on fallback=true, passes through when Orbit off", async (t) => {
  const payload = {
    model: "gpt-6.2-astra",
    messages: [{ role: "user", content: "use tool" }],
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
  }

  const blocked = await startTestGateway(t, { orbitMode: true, orbitLegacyFallback: false })
  const resBlocked = await fetch(`${blocked.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${blocked.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resBlocked.status, 400)
  const errBody = await resBlocked.json()
  assert.equal(errBody.error.type, "invalid_request_error")
  assert.match(errBody.error.message, /protocol=chat/)
  assert.match(errBody.error.message, /model=gpt-6\.2-astra/)
  assert.match(errBody.error.message, /reason=tools/)
  assert.match(errBody.error.message, /orbit_legacy_fallback/)
  assert.equal(blocked.calls.length, 0)

  const fallbackOn = await startTestGateway(t, { orbitMode: true, orbitLegacyFallback: true })
  const resFallback = await fetch(`${fallbackOn.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${fallbackOn.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resFallback.status, 200)
  assert.ok(fallbackOn.calls.length > 0)

  const orbitOff = await startTestGateway(t, { orbitMode: false })
  const resOff = await fetch(`${orbitOff.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${orbitOff.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resOff.status, 200)
  assert.ok(orbitOff.calls.length > 0)
})

test("gateway routing: Orbit on + Anthropic with tools blocks with Anthropic error shape on fallback=false and falls back on fallback=true", async (t) => {
  const payload = {
    model: "gpt-6.2-astra",
    max_tokens: 64,
    messages: [{ role: "user", content: "use tool" }],
    tools: [{ name: "ping", input_schema: { type: "object", properties: {} } }],
  }

  const blocked = await startTestGateway(t, { orbitMode: true, orbitLegacyFallback: false })
  const resBlocked = await fetch(`${blocked.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${blocked.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resBlocked.status, 400)
  const errBody = await resBlocked.json()
  assert.equal(errBody.type, "error")
  assert.equal(errBody.error.type, "invalid_request_error")
  assert.match(errBody.error.message, /protocol=anthropic/)
  assert.match(errBody.error.message, /orbit_legacy_fallback/)
  assert.equal(blocked.calls.length, 0)

  const fallbackOn = await startTestGateway(t, { orbitMode: true, orbitLegacyFallback: true })
  const resFallback = await fetch(`${fallbackOn.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${fallbackOn.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resFallback.status, 200)
  assert.ok(fallbackOn.calls.length > 0)

  const orbitOff = await startTestGateway(t, { orbitMode: false })
  const resOff = await fetch(`${orbitOff.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${orbitOff.callerKey}` },
    body: JSON.stringify(payload),
  })
  assert.equal(resOff.status, 200)
  assert.ok(orbitOff.calls.length > 0)
})

test("plugin exposes orbit_legacy_fallback option and blocks legacy fallback when false", async (t) => {
  const token = makeFakeJwt()
  const hooks = await CodexAeonPlugin({
    magpie: {
      option: (_id, key) => {
        if (key === "orbit_mode") return true
        if (key === "orbit_legacy_fallback") return false
        return undefined
      },
    },
  }, { localProxy: false })

  const opt = hooks.auth.options.find((o) => o.key === "orbit_legacy_fallback")
  assert.ok(opt)
  assert.equal(opt.default, false)

  const loaded = await hooks.auth.loader(async () => ({
    type: "api", key: token, access: token, accountId: "acct_test", metadata: {},
  }))
  const fetchMock = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected legacy fetch when orbit_legacy_fallback is false")
  })
  const res = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-astra",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
    }),
  })
  assert.equal(res.status, 400)
  assert.equal(fetchMock.mock.callCount(), 0)
})

test("sidecar findSession does not resume across different models", () => {
  const sessionA = { model: "gpt-6.3-astra", effort: "high" }
  const byResponse = new Map([["resp_1", sessionA]])
  const byCall = new Map([["call_1", { session: sessionA, call: { callId: "call_1" } }]])
  const stores = { byResponse, byCall }

  assert.equal(findSession({ previous_response_id: "resp_1" }, [], "gpt-6.3-astra", stores), sessionA)
  assert.equal(findSession({ previous_response_id: "resp_1" }, [], "gpt-6.2-sol", stores), null)
  assert.equal(findSession({}, [{ callId: "call_1" }], "gpt-6.3-astra", stores), sessionA)
  assert.equal(findSession({}, [{ callId: "call_1" }], "gpt-6.2-sol", stores), null)
})

test("sidecar collectInput extracts all three image formats", () => {
  const url1 = "data:image/png;base64,AAA1"
  const url2 = "data:image/png;base64,BBB2"
  const url3 = "data:image/png;base64,CCC3"
  const url4 = "data:image/png;base64,DDD4"
  const collected = collectInput({
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "describe" },
          { type: "input_image", image_url: url1 },
          { type: "image_url", image_url: { url: url2 } },
          { type: "input_image", image_url: { url: url3 } },
        ],
      },
      { type: "image_url", image_url: { url: url4 } },
    ],
  })
  assert.equal(collected.text, "describe")
  assert.deepEqual(collected.images, [url1, url2, url3, url4])
})
