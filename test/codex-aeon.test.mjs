import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import http from "node:http"
import { DEFAULT_MODELS, MAX_MODEL_CONTEXT_WINDOW, toMagpieServiceTiers, normalizeEffort, clampEffortForModel, mapThinkingBudgetToEffort, normalizeModelContextWindow, normalizeServiceTier, stripProviderPrefix, RPC_METHODS } from "../lib/constants.mjs"
import { decodeJwtPayload, extractTokenMeta, parseCodexAuthText, readLocalCodexAuth, resolveUpstreamCredential, sanitizeUpstreamAccountId } from "../lib/auth.mjs"
import { buildAsbHeaders, isContextWindowExceededError } from "../lib/aeon-client.mjs"
import { buildModelsListResponse, parseResponsesRequest, parseChatRequest, parseAnthropicRequest, classifyProtocolError } from "../lib/translator.mjs"
import { createDotGateway, startServer } from "../server.mjs"
import { CodexAeonPlugin } from "../index.mjs"

process.env.CHATGPT_DOT_ORBIT_MODE = "0"

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${hdr}.${body}.sig`
}

function makeMockAsbFetch() {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request, accept: init.headers?.Accept || init.headers?.accept })

    if (body.method === RPC_METHODS.LIST_MODELS) {
      return Response.json({
        data: {
          values: [
            {
              id: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
            {
              id: "gpt-6.2-astra",
              displayName: "GPT-6.2-Astra",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
          ],
        },
      })
    }

    if (body.method === RPC_METHODS.READ_RATE_LIMITS) {
      return Response.json({
        rateLimits: {
          planType: "PLAN_TYPE_PLUS",
          primary: { usedPercent: "12", windowDurationMins: "300", resetsAt: "1796766497" },
          secondary: { usedPercent: "45", windowDurationMins: "10080", resetsAt: "1796891824" },
          credits: { hasCredits: false, balance: "0" },
        },
      })
    }

    throw new Error("Unexpected upstream call: " + body.method)
  }
  return { fetchImpl, calls }
}

test("normalizeEffort, normalizeServiceTier, and stripProviderPrefix handle ultra, fast, priority, and prefixes", () => {
  assert.equal(normalizeEffort("ultra"), "ultra")
  assert.equal(normalizeEffort("EXTRA_HIGH"), "xhigh")
  assert.equal(normalizeEffort("unknown", "high"), "high")
  assert.equal(normalizeServiceTier("fast"), "fast")
  assert.equal(normalizeServiceTier("priority"), "fast")
  assert.equal(normalizeServiceTier("PRIORITY"), "fast")
  assert.equal(normalizeServiceTier("flex"), "flex")
  assert.equal(normalizeServiceTier("ultrafast"), "ultrafast")
  assert.equal(normalizeServiceTier("default", "fast"), null)
  assert.equal(normalizeServiceTier("standard", "fast"), null)
  assert.equal(normalizeServiceTier("auto", "fast"), null)
  assert.equal(normalizeServiceTier(null, "fast"), null)
  assert.equal(normalizeServiceTier(undefined, "fast"), "fast")
  assert.equal(stripProviderPrefix("codex-aeon/gpt-6.2-astra"), "gpt-6.2-astra")
  assert.equal(stripProviderPrefix("Codex Aeon · GPT-6.1 Terra"), "gpt-6.1-terra")
  assert.equal(stripProviderPrefix("ChatGPT Dot · GPT-6.1 Terra"), "gpt-6.1-terra")
})

test("JWT decoding and auth.json parsing extract account_id, email, plan, exp", () => {
  const jwt = makeFakeJwt({
    exp: 1800000000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-123", chatgpt_plan_type: "plus" },
    "https://api.openai.com/profile": { email: "dev@example.com" },
  })
  const decoded = decodeJwtPayload(jwt)
  assert.equal(decoded.exp, 1800000000)

  const meta = extractTokenMeta(jwt, "")
  assert.equal(meta.accountId, "acct-123")
  assert.equal(meta.email, "dev@example.com")
  assert.equal(meta.plan, "plus")
  assert.equal(meta.expires, 1800000000 * 1000)

  const parsed = parseCodexAuthText(JSON.stringify({ tokens: { access_token: jwt, refresh_token: "rt_1" } }))
  assert.equal(parsed.accountId, "acct-123")
  assert.equal(parsed.refreshToken, "rt_1")
})

test("Responses, Chat, and Anthropic parsers map model, effort, service_tier, instructions, and input", () => {
  const r = parseResponsesRequest(
    {
      model: "codex-aeon/gpt-6.2-astra",
      instructions: "Be brief",
      reasoning: { effort: "ultra" },
      service_tier: "priority",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    },
    { defaultServiceTier: null },
  )
  assert.equal(r.model, "gpt-6.2-astra")
  assert.equal(r.effort, "max")
  assert.equal(r.serviceTier, "fast")
  assert.equal(r.baseInstructions, "Be brief")
  assert.equal(r.stream, true)
  assert.deepEqual(r.inputItems, [{ text: { text: "hi" } }])

  // Explicit service_tier: "default" overrides plugin default "fast"
  const rOptOut = parseResponsesRequest(
    { model: "gpt-6.2-sol", service_tier: "default", input: "hi" },
    { defaultServiceTier: "fast" },
  )
  assert.equal(rOptOut.serviceTier, null)

  // Missing service_tier inherits defaultServiceTier or headerServiceTier
  const c = parseChatRequest(
    {
      model: "gpt-6.2-sol",
      reasoning_effort: "max",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
      ],
    },
    { defaultServiceTier: "fast" },
  )
  assert.equal(c.effort, "max")
  assert.equal(c.serviceTier, "fast")
  assert.equal(c.baseInstructions, "sys")

  const a = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      system: "anthro sys",
      output_config: { effort: "ultra" },
      messages: [{ role: "user", content: "ping" }],
    },
    { headerServiceTier: "fast" },
  )
  assert.equal(a.effort, "max")
  assert.equal(a.serviceTier, "fast")
  assert.equal(a.baseInstructions, "anthro sys")
})

test("Local gateway HTTP server serves UI, /v1/models, /v1/responses, /v1/chat/completions, /v1/messages", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-test-"))
  const statePath = path.join(tmpDir, "state.json")
  const { fetchImpl, calls } = makeMockAsbFetch()
  const orbitClient = {
    async chat({ onDelta }) {
      onDelta?.("PO")
      onDelta?.("NG")
      return { text: "PONG" }
    },
  }
  const gw = createDotGateway({ port: 0, statePath, fetchImpl, orbitClient })
  gw.store.update({
    upstreamAuth: { accessToken: "mock-jwt", accountId: "acct-mock", email: "mock@test", source: "manual" },
  })

  await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
  const port = gw.server.address().port
  const base = `http://127.0.0.1:${port}`
  const key = { Authorization: `Bearer ${gw.store.activeCallerKey()}` }

  try {
    // 1. UI HTML
    const uiRes = await fetch(`${base}/`)
    assert.equal(uiRes.status, 200)
    const html = await uiRes.text()
    assert.match(html, /检测协议/)
    assert.match(html, /逐个检测已选模型/)
    assert.match(html, /速度档位/)
    assert.match(html, /serviceTierSeg/)
    assert.ok(!html.includes("aeon_child 实时流测试台"))
    assert.ok(!html.includes("选择图片"))
    assert.ok(!html.includes("__UI_TOKEN_PLACEHOLDER__"))

    // 2. /v1/models
    const mRes = await fetch(`${base}/v1/models`, { headers: key })
    assert.equal(mRes.status, 200)
    const mJson = await mRes.json()
    assert.equal(mJson.object, "list")
    assert.ok(mJson.data.some((m) => m.id === "gpt-6.2-astra"))

    // 3. /v1/responses non-stream with service_tier: "priority" -> normalized "fast"
    const rRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...key },
      body: JSON.stringify({ model: "gpt-6.2-astra", reasoning: { effort: "ultra" }, service_tier: "priority", input: "hi", stream: false }),
    })
    assert.equal(rRes.status, 200)
    const rJson = await rRes.json()
    assert.equal(rJson.output_text, "PONG")
    assert.equal(rJson.usage.input_tokens, 0)
    assert.equal((await fetch(base + "/api/ui/diagnostics")).status, 403)
    const records = await (await fetch(base + "/api/ui/diagnostics", {
      headers: { "X-UI-Token": gw.uiToken },
    })).json()
    assert.equal(records[0].route, "Orbit 文本")
    assert.equal(records[0].requested, "ultra")
    assert.equal(records[0].effort, "max")
    assert.equal(records[0].status, "完成")
    assert.ok(!JSON.stringify(records).includes("PONG"))

    // 4. /v1/chat/completions stream with X-Codex-Service-Tier: fast
    const cRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Codex-Service-Tier": "fast", ...key },
      body: JSON.stringify({ model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    assert.equal(cRes.status, 200)
    const cText = await cRes.text()
    assert.match(cText, /"content":"PO"/)
    assert.match(cText, /data: \[DONE\]/)

    // 5. /v1/messages non-stream
    const aRes = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": gw.store.activeCallerKey() },
      body: JSON.stringify({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(aRes.status, 200)
    const aJson = await aRes.json()
    assert.equal(aJson.type, "message")
    assert.ok(aJson.content.some((b) => b.type === "text" && b.text === "PONG"))

    // 6. UI CSRF protection + persisting defaultServiceTier + detect-protocol tier echo
    const badUi = await fetch(`${base}/api/ui/state`)
    assert.equal(badUi.status, 403)
    const saveTier = await fetch(`${base}/api/ui/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-UI-Token": gw.uiToken },
      body: JSON.stringify({ defaultServiceTier: "fast" }),
    })
    assert.equal(saveTier.status, 200)
    const savedJson = await saveTier.json()
    assert.equal(savedJson.state.defaultServiceTier, "fast")

    const probeRes = await fetch(`${base}/api/ui/detect-protocol`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-UI-Token": gw.uiToken },
      body: JSON.stringify({ model: "gpt-6.2-astra", effort: "low" }),
    })
    assert.equal(probeRes.status, 200)
    const probeJson = await probeRes.json()
    assert.equal(probeJson.requestedServiceTier, "fast")
    assert.equal(probeJson.transport, "orbit")
    const stream = await fetch(base + "/api/ui/test-stream", {
      method: "POST",
      headers: { "X-UI-Token": gw.uiToken },
      body: JSON.stringify({ model: "gpt-6.2-astra", prompt: "ping" }),
    })
    const events = (await stream.text()).trim().split("\n").map(line => JSON.parse(line))
    assert.equal(events.at(-1).transport, "orbit")
    assert.equal(events.at(-1).text, "PONG")
    assert.deepEqual(calls.map(call => call.method), [RPC_METHODS.LIST_MODELS])
  } finally {
    gw.server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("parseResponsesRequest reads additional_tools input items and skips non-conversation items; ultrafast default upgrades priority", () => {
  const req = parseResponsesRequest(
    {
      model: "gpt-6-astra",
      service_tier: "priority",
      input: [
        {
          type: "additional_tools",
          tools: [
            { type: "function", name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } },
          ],
        },
        { type: "reasoning", summary: [] },
        { type: "item_reference", id: "rs_1" },
        { role: "user", content: [{ type: "input_text", text: "List files" }] },
      ],
    },
    { defaultServiceTier: "ultrafast" },
  )
  assert.ok(req.dynamicTools.some((t) => t.function.name === "read_file"))
  assert.equal(req.serviceTier, "ultrafast")
  assert.equal(JSON.stringify(req.inputItems).includes("additional_tools"), false)
  assert.match(JSON.stringify(req.inputItems), /List files/)
  assert.equal(parseResponsesRequest({ model: "gpt-6-astra", service_tier: "priority", input: "hi" }).serviceTier, "fast")
})

test("Local gateway rejects foreign Origin / Host (CSRF + DNS rebinding) and keeps /health minimal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-test-"))
  const statePath = path.join(tmpDir, "state.json")
  const { fetchImpl } = makeMockAsbFetch()
  const gw = createDotGateway({ port: 0, statePath, fetchImpl })
  gw.store.update({
    upstreamAuth: { accessToken: "mock-jwt", accountId: "acct-mock", email: "mock@test", source: "manual" },
  })
  await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
  const port = gw.server.address().port
  const base = `http://127.0.0.1:${port}`
  const rawGet = (pathName, headers) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: pathName, method: "GET", headers }, (res) => {
        let body = ""
        res.on("data", (c) => (body += c))
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
      })
      req.on("error", reject)
      req.end()
    })
  try {
    const evil = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi", stream: false }),
    })
    assert.equal(evil.status, 403)
    assert.equal(evil.headers.get("access-control-allow-origin"), null)

    const nullOrigin = await fetch(`${base}/v1/models`, { headers: { Origin: "null" } })
    assert.equal(nullOrigin.status, 403)

    const evilPage = await fetch(`${base}/`, { headers: { Origin: "https://evil.example" } })
    assert.equal(evilPage.status, 403)

    const rebound = await rawGet("/", { Host: `attacker.example:${port}` })
    assert.equal(rebound.status, 403)
    assert.ok(!rebound.body.includes(gw.uiToken))

    const own = await fetch(`${base}/v1/models`, { headers: { Origin: base, Authorization: `Bearer ${gw.store.activeCallerKey()}` } })
    assert.equal(own.status, 200)
    assert.equal(own.headers.get("access-control-allow-origin"), base)

    const health = await fetch(`${base}/health`, { headers: { Origin: "null" } })
    assert.equal(health.status, 200)
    assert.equal(health.headers.get("access-control-allow-origin"), "null")
    const hj = await health.json()
    assert.equal(hj.upstream.connected, true)
    assert.equal(JSON.stringify(hj).includes("mock@test"), false)

    // Magpie's sandboxed console page sends Origin: null; it may use the UI API with the token only.
    const sandboxPage = await fetch(`${base}/`, { headers: { Origin: "null" } })
    assert.equal(sandboxPage.headers.get("access-control-allow-origin"), null)
    const sandboxNoToken = await fetch(`${base}/api/ui/state`, { headers: { Origin: "null" } })
    assert.equal(sandboxNoToken.status, 403)
    const sandboxState = await fetch(`${base}/api/ui/state`, { headers: { Origin: "null", "X-UI-Token": gw.uiToken } })
    assert.equal(sandboxState.status, 200)
    assert.equal(sandboxState.headers.get("access-control-allow-origin"), "null")
    const preflight = await fetch(`${base}/api/ui/state`, { method: "OPTIONS", headers: { Origin: "null" } })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /X-UI-Token/)
  } finally {
    gw.server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Borrowed Codex CLI login is never refreshed with its rotating refresh_token", async () => {
  const exp = Math.floor(Date.now() / 1000) - 60
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url")
  const jwt = `e30.${payload}.sig`
  let refreshCalls = 0
  const fetchImpl = async () => {
    refreshCalls += 1
    return new Response("{}", { status: 500 })
  }
  await resolveUpstreamCredential(
    { type: "oauth", access: jwt, refresh: "rt-owned-by-codex", expires: exp * 1000, metadata: { source: "codex-cli", authPath: "/nonexistent/auth.json" } },
    { fetchImpl },
  ).catch(() => {})
  assert.equal(refreshCalls, 0)
})

test("CodexAeonPlugin exposes valid Magpie/OpenCode provider hooks", async () => {
  const hooks = await CodexAeonPlugin(
    { magpie: { option: () => true } },
    { localProxy: false },
  )
  assert.equal(hooks.auth.provider, "codex-aeon")
  assert.equal(hooks.auth.rotating, true)
  assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 2)
  assert.ok(Array.isArray(hooks.auth.options))
  assert.ok(!hooks.auth.options.some((o) => o.key === "orbit_legacy_fallback"))
  assert.ok(hooks.auth.options.some((o) => o.key === "ultrafast_mode"))
  assert.ok(hooks.auth.options.some((o) => o.key === "fast_mode"))

  const cfg = { provider: { "codex-aeon": { models: { "gpt-image-2": {} } } } }
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].npm, "@ai-sdk/openai")
  assert.equal(Object.keys(cfg.provider["codex-aeon"].models).length, DEFAULT_MODELS.length)
  assert.ok(cfg.provider["codex-aeon"].models["gpt-6.3-astra"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].name, "ChatGPT Dot · GPT-6.2-Astra")
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].fast, true)
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].serviceTiers, ["priority"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-image-2"], undefined)
})


function withSandboxHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-home-"))
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, MAGPIE_CONFIG_DIR: process.env.MAGPIE_CONFIG_DIR }
  process.env.HOME = home
  process.env.CODEX_HOME = path.join(home, ".codex")
  process.env.MAGPIE_CONFIG_DIR = path.join(home, ".config", "magpie")
  const jwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-sbx" } })
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true })
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: jwt, refresh_token: "rt-codex", account_id: "acct-sbx" } }))
  fs.mkdirSync(path.join(home, ".config", "magpie"), { recursive: true })
  fs.writeFileSync(path.join(home, ".config", "magpie", "logins.json"), JSON.stringify([{ id: "1", agent: "codex", auth: { tokens: { access_token: jwt } } }]))
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
  return Promise.resolve().then(() => fn(home)).finally(restore)
}

test("Signed out: loader, server and gateway never fall back to ~/.codex/auth.json or magpie's logins.json", async () => {
  await withSandboxHome(async (home) => {
    assert.equal(await resolveUpstreamCredential(null), null)
    const hooks = await CodexAeonPlugin({ magpie: { option: () => false } }, { localProxy: false })
    assert.deepEqual(await hooks.auth.loader(async () => undefined), {})

    const { fetchImpl } = makeMockAsbFetch()
    const gw = createDotGateway({ port: 0, statePath: path.join(home, "state.json"), fetchImpl })
    await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${gw.server.address().port}`
    try {
      const health = await (await fetch(`${base}/health`)).json()
      assert.equal(health.upstream.connected, false)
      const r = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${gw.store.activeCallerKey()}` } })
      assert.equal(r.status, 401)

      // Explicit import stores the login as the plugin's own credential, without Codex's refresh token.
      const sync = await fetch(`${base}/api/ui/auth/sync-local`, { method: "POST", headers: { "X-UI-Token": gw.uiToken } })
      assert.equal(sync.status, 200)
      assert.equal(gw.store.get().upstreamAuth.source, "codex-cli")
      assert.equal(gw.store.get().upstreamAuth.refreshToken, "")
      assert.equal((await (await fetch(`${base}/health`)).json()).upstream.connected, true)
    } finally {
      gw.server.close()
    }
    assert.ok(readLocalCodexAuth(path.join(home, ".codex", "auth.json")))
  })
})

test("Local gateway requires a caller key by default, including state saved by older versions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-key-"))
  const statePath = path.join(tmpDir, "state.json")
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, requireCallerKey: false }))
  const { fetchImpl } = makeMockAsbFetch()
  const gw = createDotGateway({ port: 0, statePath, fetchImpl })
  gw.store.update({ upstreamAuth: { accessToken: "mock-jwt", accountId: "acct-mock", source: "manual" } })
  await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${gw.server.address().port}`
  try {
    assert.equal(gw.store.get().requireCallerKey, true)
    const body = JSON.stringify({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "hi" }] })
    const noKey = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body })
    assert.equal(noKey.status, 401)
    const badKey = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer sk-anything" } })
    assert.equal(badKey.status, 401)
    const ok = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${gw.store.activeCallerKey()}` } })
    assert.equal(ok.status, 200)
  } finally {
    gw.server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("startServer handle.stop closes the gateway and keeps it closed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-stop-"))
  try {
    const svc = await startServer({ port: 0, statePath: path.join(tmpDir, "state.json") })
    const port = svc.server.address().port
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
    svc.stop()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(svc.server.listening, false)
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("local_proxy option off keeps the local gateway from starting", async () => {
  const probe = http.createServer()
  await new Promise((r) => probe.listen(0, "127.0.0.1", r))
  const port = probe.address().port
  await new Promise((r) => probe.close(r))
  const asked = []
  await CodexAeonPlugin({ magpie: { option: (id, key) => (asked.push(`${id}/${key}`), false) } }, { port })
  await new Promise((r) => setTimeout(r, 100))
  assert.ok(asked.includes("codex-aeon/local_proxy"))
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
})

test("resolveUpstreamCredential and buildAsbHeaders strip email/placeholder labels and emit UUID + FedRAMP headers", async () => {
  const jwt = makeFakeJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "1658cf7f-cd95-47bd-8054-6a4eb248d499",
      chatgpt_user_id: "user-alice-1",
      chatgpt_plan_type: "team",
      chatgpt_account_is_fedramp: true,
    },
    "https://api.openai.com/profile": { email: "alice@example.com" },
  })

  // Magpie plugin-auth.json stores email in top-level accountId for UI display; upstream header must use UUID.
  const cred = await resolveUpstreamCredential(
    {
      type: "oauth",
      access: jwt,
      refresh: "",
      expires: Date.now() + 3600_000,
      accountId: "alice@example.com",
      metadata: {
        accountId: "1658cf7f-cd95-47bd-8054-6a4eb248d499",
        email: "alice@example.com",
        plan: "team",
        source: "import",
      },
    },
  )
  assert.equal(cred.accountId, "1658cf7f-cd95-47bd-8054-6a4eb248d499")
  assert.equal(cred.userId, "user-alice-1")
  assert.equal(cred.email, "alice@example.com")
  assert.equal(cred.isFedramp, true)

  const hdrs = buildAsbHeaders(cred)
  assert.equal(hdrs["ChatGPT-Account-Id"], "1658cf7f-cd95-47bd-8054-6a4eb248d499")
  assert.equal(hdrs["X-OpenAI-Fedramp"], "true")

  // Defensive sanitization at buildAsbHeaders boundary even if caller passes a placeholder label directly.
  assert.equal(sanitizeUpstreamAccountId("alice@example.com"), "")
  assert.equal(sanitizeUpstreamAccountId("codex-local"), "")
  assert.equal(sanitizeUpstreamAccountId("codex-imported"), "")
  const directHdrs = buildAsbHeaders({ accessToken: jwt, accountId: "codex-local" })
  assert.equal(directHdrs["ChatGPT-Account-Id"], "1658cf7f-cd95-47bd-8054-6a4eb248d499")
  assert.equal(directHdrs["X-OpenAI-Fedramp"], "true")
})

test("ContextWindowExceeded maps to protocol-standard compaction errors", async () => {
  const overflowMsg = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."

  assert.equal(isContextWindowExceededError(overflowMsg), true)
  assert.equal(isContextWindowExceededError("arbitrary error", "contextWindowExceeded"), true)
  assert.equal(classifyProtocolError("responses", new Error(overflowMsg)).code, "context_length_exceeded")
  assert.equal(classifyProtocolError("anthropic", new Error(overflowMsg)).type, "invalid_request_error")
  assert.match(classifyProtocolError("anthropic", new Error(overflowMsg)).message, /prompt is too long/i)

})

test("/responses/compact returns HTTP 404 unsupported_endpoint instead of misrouting to Chat", async () => {
  const jwt = makeFakeJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-compact", chatgpt_user_id: "user-compact" },
  })
  const hooks = await CodexAeonPlugin({ magpie: { option: () => false } }, { localProxy: false })
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: jwt }))
  const res = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses/compact", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-astra", input: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 404)
  const j = await res.json()
  assert.equal(j.error.code, "unsupported_endpoint")

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-compact-"))
  const gw = createDotGateway({ port: 0, statePath: path.join(tmpDir, "state.json"), fetchImpl: makeMockAsbFetch().fetchImpl })
  gw.store.update({ upstreamAuth: { accessToken: jwt, accountId: "acct-compact", source: "manual" } })
  await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
  try {
    const port = gw.server.address().port
    const srvRes = await fetch(`http://127.0.0.1:${port}/v1/responses/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${gw.store.activeCallerKey()}` },
      body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi" }),
    })
    assert.equal(srvRes.status, 404)
    const sj = await srvRes.json()
    assert.equal(sj.error.code, "unsupported_endpoint")
  } finally {
    gw.server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Plugin entrypoints export only functions (OpenCode 1.x + Magpie contract)", async () => {
  const idxMod = await import("../index.mjs")
  const ocMod = await import("../opencode.mjs")
  assert.deepEqual(Object.keys(idxMod), ["CodexAeonPlugin"])
  assert.deepEqual(Object.keys(ocMod), ["CodexAeonPlugin"])
  assert.equal(typeof idxMod.CodexAeonPlugin, "function")
  assert.equal(typeof ocMod.CodexAeonPlugin, "function")
})

test("Concurrent OAuth refresh shares a single in-flight request (no double-spend of rotating refresh_token)", async () => {
  const expiredJwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) - 60 })
  const freshJwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-sf" } })
  let refreshCalls = 0
  const fetchImpl = async () => {
    refreshCalls += 1
    await new Promise((r) => setTimeout(r, 30))
    return Response.json({ access_token: freshJwt, refresh_token: "rt-next-sf", expires_in: 3600 })
  }
  const stored = {
    type: "oauth",
    access: expiredJwt,
    refresh: `rt-singleflight-${Date.now()}`,
    expires: Date.now() - 60_000,
    metadata: { source: "oauth" },
  }
  const [a, b, c] = await Promise.all([
    resolveUpstreamCredential(stored, { fetchImpl }),
    resolveUpstreamCredential(stored, { fetchImpl }),
    resolveUpstreamCredential(stored, { fetchImpl }),
  ])
  assert.equal(refreshCalls, 1)
  assert.equal(a.accessToken, freshJwt)
  assert.equal(b.accessToken, freshJwt)
  assert.equal(c.accessToken, freshJwt)
  assert.equal(a.refreshToken, "rt-next-sf")
})

test("872K max context window: normalizeModelContextWindow, buildModelsListResponse, and context override", async () => {
  assert.equal(normalizeModelContextWindow(true), MAX_MODEL_CONTEXT_WINDOW)
  assert.equal(normalizeModelContextWindow("872k"), 872000)
  assert.equal(normalizeModelContextWindow("default"), null)
  assert.equal(normalizeModelContextWindow(999999), 872000)

  const listMax = buildModelsListResponse(DEFAULT_MODELS, { maxContextWindow: true })
  const astraMax = listMax.data.find((m) => m.id === "gpt-6.2-astra")
  assert.equal(astraMax.context_length, 872000)

  const listDef = buildModelsListResponse(DEFAULT_MODELS, { maxContextWindow: false })
  const astraDef = listDef.data.find((m) => m.id === "gpt-6.2-astra")
  assert.equal(astraDef.context_length, 272000)

  const parsed = parseResponsesRequest(
    { model: "gpt-6.2-astra", input: "hi" },
    { modelContextWindow: MAX_MODEL_CONTEXT_WINDOW },
  )
  assert.equal(parsed.modelContextWindow, 872000)
  const parsedHdr = parseResponsesRequest(
    { model: "gpt-6.2-astra", input: "hi" },
    { modelContextWindow: MAX_MODEL_CONTEXT_WINDOW, headerContextWindow: "default" },
  )
  assert.equal(parsedHdr.modelContextWindow, null)
})

test("reasoning.effort aliases, persistent support, Anthropic thinking budget mapping, and Luna clamp", () => {
  assert.equal(normalizeEffort("persistent"), "persistent")
  assert.equal(normalizeEffort("ultra"), "ultra")
  assert.equal(normalizeEffort("standard"), "medium")
  assert.equal(normalizeEffort("extended"), "high")
  assert.equal(normalizeEffort("extra_high"), "xhigh")
  assert.equal(mapThinkingBudgetToEffort(2048), "low")
  assert.equal(mapThinkingBudgetToEffort(10000), "medium")
  assert.equal(mapThinkingBudgetToEffort(20000), "high")
  assert.equal(mapThinkingBudgetToEffort(36000), "xhigh")
  assert.equal(mapThinkingBudgetToEffort(64000), "max")
  assert.equal(clampEffortForModel("gpt-6-luna", "max"), "max")

  const anth = parseAnthropicRequest({
    model: "gpt-6.2-astra",
    thinking: { type: "enabled", budget_tokens: 32000 },
    messages: [{ role: "user", content: "think hard" }],
  })
  assert.equal(anth.effort, "xhigh")
})

test("Structured output invalid JSON schema returns HTTP 400 invalid_json_schema", async () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "Return JSON",
    text: {
      format: {
        type: "json_schema",
        name: "bad_schema",
        strict: true,
        schema: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
          additionalProperties: true,
        },
      },
    },
  })
  const { orbitRoute } = await import("../lib/orbit-native-sidecar.mjs")
  const route = orbitRoute("responses", { model: parsed.model }, parsed.outputSchemaError)
  assert.equal(route.blocked.error.code, "invalid_json_schema")
})

test("Local gateway self-healing port takeover and CSP-safe /health.svg readiness probe", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-takeover-"))
  const statePath = path.join(tmpDir, "state.json")
  const first = await startServer({ port: 0, statePath, silentOnBusy: false })
  const port = first.port
  let second = null
  try {
    const svgRes = await fetch(`http://127.0.0.1:${port}/health.svg`, { headers: { Origin: "null" } })
    assert.equal(svgRes.status, 200)
    assert.ok((svgRes.headers.get("content-type") || "").includes("image/svg+xml"))
    assert.equal(svgRes.headers.get("access-control-allow-origin"), "null")
    assert.ok((await svgRes.text()).includes("<svg"))

    second = await startServer({
      port,
      statePath,
      silentOnBusy: true,
      retryOnBusy: true,
      retryInitialAttempts: 1,
      retryInitialDelayMs: 20,
      retryPollMs: 100,
    })
    assert.equal(second.listening, false)
    assert.equal(second.reused, true)

    first.stop()
    await new Promise((r) => setTimeout(r, 80))
    const claimed = await second.ensureListening()
    assert.equal(claimed, true)
    assert.equal(second.listening, true)
    assert.equal(second.reused, false)

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(healthRes.status, 200)
    const healthJson = await healthRes.json()
    assert.equal(healthJson.ok, true)
    assert.equal(typeof healthJson.pid, "number")
  } finally {
    first.stop()
    second?.stop?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Fast mode end-to-end: toMagpieServiceTiers, Anthropic speed+auto resolution, and model catalog metadata", () => {
  assert.deepEqual(toMagpieServiceTiers(["fast"]), ["priority"])
  assert.deepEqual(toMagpieServiceTiers(["fast", "ultrafast"]), ["priority", "ultrafast"])
  assert.deepEqual(toMagpieServiceTiers([]), [])

  const anthFast = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      service_tier: "default",
      speed: "fast",
      messages: [{ role: "user", content: "hi" }],
    },
    {},
  )
  assert.equal(anthFast.serviceTier, "fast")

  const anthAuto = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      service_tier: "auto",
      messages: [{ role: "user", content: "hi" }],
    },
    { defaultServiceTier: "fast" },
  )
  assert.equal(anthAuto.serviceTier, "fast")
})

test("auth.import() of Codex auth.json drops rotating refresh_token and auth.refresh() makes no OAuth request", async () => {
  const prevDisable = process.env.CODEX_AEON_DISABLE_LOCAL_SERVER
  const prevFetch = globalThis.fetch
  process.env.CODEX_AEON_DISABLE_LOCAL_SERVER = "1"
  const oauthCalls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("auth.openai.com/oauth/token")) {
      oauthCalls.push({ url: u, body: init?.body })
      throw new Error("OAuth refresh must never be called for imported Codex auth.json")
    }
    if (u.includes("codex-cloud-backend.chatgpt.com/grpc") || u.includes("ListModels")) {
      return new Response(JSON.stringify({ data: { values: [{ id: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" }] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    throw new Error(`Unexpected fetch: ${u}`)
  }
  try {
    const hooks = await CodexAeonPlugin({
      magpie: { option: () => false },
    })
    const accessToken = makeFakeJwt({
      email: "codex-import@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-imported",
        chatgpt_plan_type: "plus",
      },
    })
    const authJson = JSON.stringify({
      tokens: {
        access_token: accessToken,
        refresh_token: "rt-codex-cli-never-spend",
        account_id: "acct-imported",
      },
    })

    const results = await hooks.auth.import([authJson])
    assert.equal(results.length, 1)
    assert.equal(results[0].type, "success")
    assert.equal(results[0].refresh, "")
    assert.equal(results[0].metadata?.source, "codex-cli")

    const refreshed = await hooks.auth.refresh({
      type: "oauth",
      access: results[0].access,
      refresh: results[0].refresh,
      expires: results[0].expires,
      accountId: results[0].accountId,
      metadata: results[0].metadata,
    })
    assert.equal(refreshed, undefined)

    // Legacy stored credentials with source: "import" also never spend refresh_token
    const legacyRefreshed = await hooks.auth.refresh({
      type: "oauth",
      access: results[0].access,
      refresh: "rt-legacy-imported",
      expires: Date.now() - 1000,
      accountId: results[0].accountId,
      metadata: { ...results[0].metadata, source: "import" },
    })
    assert.equal(legacyRefreshed, undefined)

    const resolvedLegacy = await resolveUpstreamCredential(
      {
        type: "oauth",
        access: results[0].access,
        refresh: "rt-legacy-imported",
        expires: Date.now() - 1000,
        metadata: { ...results[0].metadata, source: "import" },
      },
      { forceRefresh: true },
    )
    assert.equal(resolvedLegacy.refreshToken, "")
    assert.equal(oauthCalls.length, 0)
  } finally {
    globalThis.fetch = prevFetch
    if (prevDisable === undefined) delete process.env.CODEX_AEON_DISABLE_LOCAL_SERVER
    else process.env.CODEX_AEON_DISABLE_LOCAL_SERVER = prevDisable
  }
})

test("only 6.3 Astra accepts both extended efforts across all three protocols", () => {
  for (const effort of ["ultra", "persistent"]) {
    for (const model of ["gpt-6.3-astra", "gpt-6.2-astra", "unknown"]) {
      const expected = model === "gpt-6.3-astra" ? effort : "max"
      assert.equal(parseResponsesRequest({ model, reasoning: { effort } }).effort, expected)
      assert.equal(parseChatRequest({ model, reasoning_effort: effort }).effort, expected)
      assert.equal(parseAnthropicRequest({ model, output_config: { effort } }).effort, expected)
    }
  }
})

test("diagnostics retain ten recent requests and propagate stream cancellation", async () => {
  const { diagnose, recentRequests } = await import("../lib/diagnostics.mjs")
  const parsed = { protocol: "responses", model: "gpt-6.3-astra" }
  for (let i = 0; i < 11; i++) {
    await diagnose(String(i), parsed, "Orbit 文本", "high", null, () => Response.json({}))
  }
  assert.equal(recentRequests().length, 10)
  assert.equal(recentRequests().at(-1).entry, "1")
  let cancelled = false
  const stream = new ReadableStream({ cancel() { cancelled = true } })
  const response = await diagnose("直连", parsed, "Orbit 文本", "high", null,
    () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }))
  await response.body.cancel()
  assert.ok(cancelled)
  assert.equal(recentRequests()[0].status, "已取消")
})
