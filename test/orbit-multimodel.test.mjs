import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { once } from "node:events"

import { DEFAULT_MODELS, ORBIT_NATIVE_MODELS } from "../lib/constants.mjs"
import { ORBIT_NATIVE_MODEL, orbitNativeRequestInfo, orbitRoute, stopOrbitNativeSidecar } from "../lib/orbit-native-sidecar.mjs"
import { createDotGateway } from "../server.mjs"
import { OrbitClient } from "../lib/orbit-client.mjs"
import { CodexAeonPlugin } from "../index.mjs"
import { collectInput, findSession } from "../lib/orbit-native-server.mjs"
import { codexMetadataTask, metadataJson } from "../lib/codex-metadata.mjs"

test("Magpie generates each Codex title in isolation and emits only the completed JSON", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: makeFakeJwt() }))
  const prompt = "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title.\n"
    + "Fill the structured title field with plain text.\nUser prompt:\n修复表头"
  const body = {
    model: "gpt-6.3-astra", stream: true, instructions: "unrelated environment",
    input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
    text: { format: { type: "json_schema", name: "codex_output_schema", schema: {
      type: "object", required: ["title", "description"], additionalProperties: false,
      properties: { title: { type: "string" }, description: { type: "string" } },
    } } },
  }
  const clients = new Set()
  const output = { title: "修复表头", description: "修复导出时缺失的表头" }
  t.mock.method(OrbitClient.prototype, "chat", async function (request) {
    clients.add(this)
    assert.equal(this.effort, "low")
    assert.doesNotMatch(request.prompt, /unrelated environment/)
    assert.match(request.prompt, /修复表头/)
    return { text: "```json\n" + JSON.stringify(output) + "\n```" }
  })
  const close = t.mock.method(OrbitClient.prototype, "close")
  for (const text of [body.text, undefined]) {
    const response = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
      method: "POST", body: JSON.stringify({ ...body, text }),
    })
    const events = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)))
    assert.equal(events.at(-1).type, "response.completed")
    const done = events.find(event => event.type === "response.output_item.done")
    assert.deepEqual(JSON.parse(done.item.content[0].text), output)
    assert.deepEqual(events.at(-1).response.output, [done.item])
  }
  assert.equal(clients.size, 2)
  assert.equal(close.mock.callCount(), 2)
  assert.equal(codexMetadataTask({ ...body, input: "解释这段模板\n" + prompt }), null)
  assert.equal(codexMetadataTask({ ...body, previous_response_id: "resp_other" }), null)
  const suggestions = "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this Projectless task"
  assert.equal(codexMetadataTask({ input: suggestions }).kind, "suggestions")
  assert.equal(codexMetadataTask({ input: "帮我分析提示词\n" + suggestions }), null)
  for (const content of [prompt, suggestions]) {
    const combined = [{ role: "user", content: [
      { type: "input_text", text: "# AGENTS.md instructions\nlocal environment" },
      { type: "input_text", text: "<environment_context>\n<cwd>/tmp</cwd>\n</environment_context>" },
      { type: "input_text", text: content },
    ] }]
    assert.equal(codexMetadataTask({ input: combined }).prompt, content)
    combined[0].content[0].text = "解释以下提示词"
    assert.equal(codexMetadataTask({ input: combined }), null)
    assert.equal(codexMetadataTask({
      input: [{ role: "assistant", content: "paste template" }, { role: "user", content }],
    }), null)
  }
  assert.throws(() => metadataJson("title", '{"title":"missing description"}'))
  assert.throws(() => metadataJson("suggestions", '{"suggestions":[{"title":"missing prompt"}]}'))
  assert.equal(metadataJson("suggestions", '{"suggestions":[]}'), '{"suggestions":[]}')
})

test("a title deadline allows one retry while user cancellation stops immediately", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: makeFakeJwt() }))
  const timeout = t.mock.method(AbortSignal, "timeout", () => {
    const timer = new AbortController()
    queueMicrotask(() => timer.abort())
    return timer.signal
  })
  const chat = t.mock.method(OrbitClient.prototype, "chat", ({ signal }) =>
    new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })))
  const send = signal => loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST", signal, body: JSON.stringify({
      model: "gpt-6.3-astra",
      input: "You are a helpful assistant. You will be presented with a user prompt,\nFill the structured title field with plain text.\nUser prompt:\ntest",
    }),
  })
  assert.equal((await send()).status, 502)
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [12000, 14000])
  await assert.rejects(send(AbortSignal.abort()), { name: "AbortError" })
  assert.equal(chat.mock.callCount(), 2)
})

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

async function startTestGateway(t, { orbitMode, orbitLegacyFallback, fetchImpl } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-multimodel-"))
  const statePath = path.join(dir, "state.json")
  const calls = []
  const unexpectedFetch = async url => {
    calls.push(url)
    throw new Error("Unexpected upstream call")
  }
  fs.writeFileSync(statePath, JSON.stringify({
    orbitMode: false, orbitLegacyFallback: true, imageDotFallback: true,
    models: [{ id: "gpt-image-2", selected: true }, { id: "gpt-6.2-astra", selected: true }],
    customModels: [{ id: "gpt-image-1" }],
  }))
  const gw = createDotGateway({
    port: 0,
    host: "127.0.0.1",
    statePath,
    fetchImpl: fetchImpl ?? unexpectedFetch,
    orbitMode,
    orbitLegacyFallback,
  })
  assert.deepEqual(gw.store.get().models.map(model => model.id), ["gpt-6.2-astra"])
  assert.deepEqual(gw.store.get().customModels, [])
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
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra", reasoning: { effort: "ultra" } }).effort, "ultra")
  assert.equal(orbitNativeRequestInfo({ model: "gpt-6.3-astra" }).effort, "medium")
})

test("Magpie logs a text effort downgrade once and preserves supported header efforts", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const token = makeFakeJwt()
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: token, access: token }))
  const efforts = []
  t.mock.method(OrbitClient.prototype, "chat", async function () {
    efforts.push(this.effort)
    return { text: "PONG" }
  })
  const logs = []
  t.mock.method(console, "log", line => logs.push(line))
  for (const model of ["codex-aeon/gpt-6.3-astra", "gpt-6.2-sol"]) {
    const response = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
      method: "POST",
      headers: { "x-codex-reasoning-effort": "persistent" },
      body: JSON.stringify({ model, input: "ping" }),
    })
    assert.equal((await response.json()).output_text, "PONG")
  }
  assert.deepEqual(efforts, ["persistent", "max"])
  assert.deepEqual(logs.filter(line => line.includes("档位降级")), [
    "[orbit] 档位降级：请求 persistent，实际 max（模型 gpt-6.2-sol 不支持 persistent）",
  ])
})

test("gateway ignores legacy flags and reports Orbit errors without changing transport", async t => {
  const chat = t.mock.method(OrbitClient.prototype, "chat", async ({ prompt, onDelta }) => {
    if (prompt === "disconnect") throw new Error("connection closed")
    onDelta?.("PONG")
    return { text: "PONG" }
  })
  const { baseUrl, callerKey, calls } = await startTestGateway(t, { orbitMode: false, orbitLegacyFallback: true })
  const headers = { Authorization: `Bearer ${callerKey}`, "Content-Type": "application/json" }
  const post = (path, body) => fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) })
  const model = "gpt-6.2-astra"
  const usage = await fetch(baseUrl + "/v1/dot/usage", { headers })
  assert.equal((await usage.json()).transport, "orbit")
  for (const path of ["/v1/messages", "/v1/chat/completions"]) {
    const res = await post(path, { model, messages: [], tools: [{ name: "ping", type: "function" }] })
    assert.equal(res.status, 400)
    const body = await res.json()
    if (path.endsWith("messages")) assert.equal(body.type, "error")
    assert.match(body.error.message, /reason=tools/)
    assert.doesNotMatch(body.error.message, /fallback/)
  }
  for (const route of ["direct", "auto", "aeon"]) {
    headers["x-codex-image-route"] = route
    for (const path of ["/images/edits", "/v1/images/generations", "/v1/images/edits", "/images/generations"]) {
      const res = await post(path, {})
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error.code, "image_generation_disabled")
    }
  }
  assert.equal(chat.mock.callCount(), 0)
  assert.equal((await post("/v1/responses", { model, input: "disconnect" })).status, 502)
  const retry = await post("/v1/responses", { model, input: "ping" })
  assert.equal((await retry.json()).output_text, "PONG")
  assert.equal(chat.mock.callCount(), 2)
  assert.deepEqual(calls, [])
})

test("Magpie ignores saved switches for text, unsupported tools and image endpoints", async (t) => {
  const token = makeFakeJwt()
  const hooks = await CodexAeonPlugin({
    magpie: {
      option: (_id, key) => {
        if (key === "orbit_mode") return false
        if (key === "orbit_legacy_fallback" || key === "image_dot_fallback") return true
        return undefined
      },
    },
  }, { localProxy: false })

  const removed = ["orbit_mode", "orbit_legacy_fallback", "image_dot_fallback", "warm_thread_pool"]
  assert.ok(hooks.auth.options.every(option => !removed.includes(option.key)))
  const chat = t.mock.method(OrbitClient.prototype, "chat", async () => ({ text: "PONG" }))
  const loaded = await hooks.auth.loader(async () => ({
    type: "api", key: token, access: token, accountId: "acct_test", metadata: {},
  }))
  const fetchMock = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected upstream fetch")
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
  for (const endpoint of ["generations", "edits"]) {
    const image = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/images/" + endpoint, {
      method: "POST", headers: { "x-codex-image-route": "aeon" }, body: "invalid",
    })
    assert.equal(image.status, 400)
    assert.equal((await image.json()).error.code, "image_generation_disabled")
  }
  assert.equal(chat.mock.callCount(), 0)
  const text = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "gpt-6.2-astra", input: "ping" }),
  })
  assert.equal((await text.json()).output_text, "PONG")
  assert.equal(chat.mock.callCount(), 1)
  assert.equal(fetchMock.mock.callCount(), 0)
})

test("Magpie forwards images and tools only to the Orbit sidecar, including on failure", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const token = makeFakeJwt()
  const loaded = await hooks.auth.loader(async () => ({
    type: "api", key: token, access: token, accountId: "acct_test",
  }))
  t.after(() => stopOrbitNativeSidecar())
  const requests = []
  const localFetch = globalThis.fetch
  const chat = t.mock.method(OrbitClient.prototype, "chat", async () => {
    throw new Error("Unexpected text request")
  })
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const endpoint = new URL(url)
    assert.equal(endpoint.hostname, "127.0.0.1")
    if (endpoint.pathname === "/health") return localFetch(url, init)
    assert.ok(init.headers["x-orbit-ticket"])
    assert.ok(!JSON.stringify(init).includes(token))
    requests.push([endpoint.pathname, JSON.parse(init.body)])
    if (requests.length === 2) return new Response("offline", { status: 503 })
    return Response.json({ output_text: "OK" })
  })
  const model = "gpt-6.2-astra"
  const image = { model, input: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }
  const tools = { model, input: "ping", tools: [{ type: "function", name: "ping" }] }
  const send = body => loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST", body: JSON.stringify(body),
  })
  assert.equal((await send(image)).status, 200)
  assert.equal((await send(tools)).ok, false)
  assert.deepEqual(requests, [["/v1/responses", image], ["/v1/responses", tools]])
  assert.equal(chat.mock.callCount(), 0)
})

test("Magpie and the local gateway preserve Codex thread headers for tool sessions", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const token = makeFakeJwt()
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: token, access: token }))
  const gateway = await startTestGateway(t)
  t.after(() => stopOrbitNativeSidecar())
  const localFetch = globalThis.fetch
  const observed = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "127.0.0.1")
    if (new URL(url).pathname === "/health") return localFetch(url, init)
    observed.push(init.headers["thread-id"])
    return Response.json({ output_text: "OK" })
  })
  for (const [base, send] of [["https://codex-cloud-backend.chatgpt.com", loaded.fetch], [gateway.baseUrl, localFetch]]) {
    const response = await send(base + "/v1/responses", {
      method: "POST",
      headers: { Authorization: "Bearer " + gateway.callerKey, "Thread-Id": "main" },
      body: JSON.stringify({ model: "gpt-6.3-astra", tools: [{ type: "function", name: "ping" }], input: "ping" }),
    })
    assert.equal(response.status, 200)
    await response.text()
  }
  assert.deepEqual(observed, ["main", "main"])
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

test("plugin and gateway reject unsupported output formats and resume tools without redeclaring them", async t => {
  const model = "gpt-6.2-astra"
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  const token = makeFakeJwt()
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: token, access: token }))
  const gateway = await startTestGateway(t)
  t.after(() => stopOrbitNativeSidecar())
  const chat = t.mock.method(OrbitClient.prototype, "chat", async () => {
    throw new Error("Unexpected text request")
  })
  const schema = { name: "answer", strict: true, schema: {
    type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false,
  } }
  const cases = [
    ["messages", { messages: [{ role: "user", content: "ping" }], output_format: { type: "json_schema", schema: schema.schema } }],
    ["messages", { messages: [], output_format: { type: "json_object" } }],
    ["messages", { messages: [], output_config: { format: { type: "json_schema", schema: schema.schema } } }],
    ["responses", { input: "ping", text: { format: { type: "json_schema", ...schema } } }],
    ["chat/completions", { messages: [], response_format: { type: "json_schema", json_schema: schema } }],
    ["responses", { tools: [{ type: "function", name: "check" }], text: { format: { type: "json_object" } } }],
  ]
  for (const [base, send] of [["https://codex-cloud-backend.chatgpt.com", loaded.fetch], [gateway.baseUrl, fetch]]) {
    const post = (endpoint, data) => send(base + "/v1/" + endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${gateway.callerKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, ...data }),
    })
    for (const [endpoint, body] of cases) {
      for (const stream of [true, false]) {
        const res = await post(endpoint, { ...body, stream })
        assert.equal(res.status, 400)
        const payload = await res.json()
        assert.equal(payload.error.code, "unsupported_response_format")
        if (endpoint === "messages") assert.equal(payload.type, "error")
      }
    }
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
      const res = await post("responses", { input: [{ type, call_id: "unknown", output: "test" }] })
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error.code, "orbit_session_missing")
    }
  }
  assert.deepEqual(orbitRoute("responses", { model, previous_response_id: "resp_123", input: "next" }), { text: true })
  assert.deepEqual(orbitRoute("responses", { model, previous_response_id: "resp_orbit_tool_123", input: "next" }), { native: true })
  assert.equal(chat.mock.callCount(), 0)
  assert.deepEqual(gateway.calls, [])
})

test("a signed-out plugin loader cannot reuse its original account", async t => {
  const hooks = await CodexAeonPlugin({}, { localProxy: false })
  let auth = { type: "api", key: makeFakeJwt() }
  const loaded = await hooks.auth.loader(async () => auth)
  const chat = t.mock.method(OrbitClient.prototype, "chat", async () => ({ text: "unexpected" }))
  auth = null
  const response = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "gpt-6.2-astra", input: "ping" }),
  })
  assert.equal(response.status, 401)
  assert.equal(chat.mock.callCount(), 0)
})

test("plugin discards a refresh completed after sign-out or account switch", async t => {
  const client = { auth: { set: t.mock.fn() } }
  const hooks = await CodexAeonPlugin({ client }, { localProxy: false })
  let auth
  let replacement
  t.mock.method(globalThis, "fetch", async () => {
    auth = replacement
    return Response.json({ access_token: "late" })
  })
  for (replacement of [null, { type: "api", key: "another-account" }]) {
    auth = { type: "oauth", access: "original", refresh: crypto.randomUUID() }
    const loaded = await hooks.auth.loader(async () => auth)
    auth.expires = Date.now() - 1
    const response = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
      method: "POST", body: JSON.stringify({ model: "gpt-6.2-astra", input: "ping" }),
    })
    assert.equal(response.status, 401)
    assert.equal(auth, replacement)
  }
  assert.equal(client.auth.set.mock.callCount(), 0)
})

test("concurrent gateway requests share the rotated login", async t => {
  const fetchImpl = t.mock.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 30))
    return Response.json({ access_token: "new", refresh_token: "next" })
  })
  const { store, baseUrl, callerKey } = await startTestGateway(t, { fetchImpl })
  store.update({ upstreamAuth: { accessToken: "first", refreshToken: crypto.randomUUID(), expires: Date.now() - 1 } })
  const request = () => fetch(baseUrl + "/v1/dot/usage", { headers: { Authorization: `Bearer ${callerKey}` } })
  const responses = await Promise.all([request(), request()])
  assert.deepEqual(responses.map(response => response.status), [200, 200])
  assert.equal(fetchImpl.mock.callCount(), 1)
  assert.equal(store.get().upstreamAuth.accessToken, "new")
})
