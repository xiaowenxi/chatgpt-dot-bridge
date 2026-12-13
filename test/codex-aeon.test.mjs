import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import http from "node:http"
import { DEFAULT_MODELS, DEFAULT_IMAGE_MODELS, MAX_MODEL_CONTEXT_WINDOW, CHATGPT_CODEX_IMAGES_GEN_URL, CHATGPT_CODEX_IMAGES_EDIT_URL, isImageGenerationModel, toMagpieServiceTiers, normalizeEffort, clampEffortForModel, mapThinkingBudgetToEffort, normalizeModelContextWindow, normalizeServiceTier, stripProviderPrefix, RPC_METHODS } from "../lib/constants.mjs"
import { decodeJwtPayload, extractTokenMeta, parseCodexAuthText, readLocalCodexAuth, resolveUpstreamCredential, sanitizeUpstreamAccountId } from "../lib/auth.mjs"
import { AeonChildSessionManager, buildAsbHeaders, credPrincipalKey, isContextWindowExceededError } from "../lib/aeon-client.mjs"
import { buildModelsListResponse, parseResponsesRequest, parseChatRequest, parseAnthropicRequest, executeProtocolRequest, classifyProtocolError } from "../lib/translator.mjs"
import { createDotGateway, startServer } from "../server.mjs"
import { CodexAeonPlugin } from "../index.mjs"

// These tests cover the legacy aeon_child transport; Orbit has its own test files.
process.env.CHATGPT_DOT_ORBIT_MODE = "0"

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${hdr}.${body}.sig`
}

function makeMockAsbFetch({ replyChunks = ["PO", "NG"], reasoningChunks = ["thinking..."], model = "gpt-6.2-astra" } = {}) {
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

    if (body.method === RPC_METHODS.PREWARM) {
      const reqTier = body.request?.serviceTier?.string || null
      const echoedTier = reqTier === "ultrafast" ? { null: {} } : reqTier ? { string: reqTier } : { null: {} }
      return Response.json({
        serviceTier: echoedTier,
        thread: {
          id: `thread-aeon-child-${calls.filter((c) => c.method === RPC_METHODS.PREWARM).length}`,
          threadSource: body.request.threadSource,
          model: body.request.model,
        },
      })
    }

    if (body.method === RPC_METHODS.ATTACH) {
      const enc = new TextEncoder()
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: body.request.threadId, turn: { id: "turn-1" } } } } } },
        ...reasoningChunks.map((d) => ({
          result: { notification: { itemReasoningSummaryTextDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "rs-1", delta: d } } } },
        })),
        ...replyChunks.map((d) => ({
          result: { notification: { itemAgentMessageDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "msg-1", delta: d } } } },
        })),
        {
          result: {
            notification: {
              threadTokenUsageUpdated: {
                params: {
                  threadId: body.request.threadId,
                  tokenUsage: { last: { inputTokens: "100", cachedInputTokens: "20", outputTokens: "8", reasoningOutputTokens: "4" } },
                },
              },
            },
          },
        },
        {
          result: {
            notification: {
              turnCompleted: { params: { threadId: body.request.threadId, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED", durationMs: "320" } } },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) {
            ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          }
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

test("executeProtocolRequest streams OpenAI Responses SSE from aeon_child Attach + AddUserMessage with serviceTier", async () => {
  const { fetchImpl, calls } = makeMockAsbFetch()
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    reasoning: { effort: "ultra" },
    service_tier: "priority",
    input: "Reply PONG",
    stream: true,
  })

  const res = await executeProtocolRequest(
    parsed,
    { accessToken: "tok", accountId: "acct-1" },
    { fetchImpl, warmPool: false },
  )
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()

  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.reasoning_summary_text\.delta/)
  assert.match(text, /event: response\.output_text\.delta/)
  assert.match(text, /"delta":"PO"/)
  assert.match(text, /"delta":"NG"/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /"output_text":"PONG"/)
  assert.match(text, /"service_tier":"fast"/)

  // Verify RPC order: Prewarm(aeon_child, fast) -> Attach(application/x-ndjson) -> AddUserMessage(gpt-6.2-astra, ultra, fast)
  assert.equal(calls[0].method, RPC_METHODS.PREWARM)
  assert.equal(calls[0].request.threadSource, "aeon_child")
  assert.deepEqual(calls[0].request.serviceTier, { string: "fast" })
  assert.equal(calls[1].method, RPC_METHODS.ATTACH)
  assert.equal(calls[1].accept, "application/x-ndjson")
  assert.equal(calls[2].method, RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(calls[2].request.model, "gpt-6.2-astra")
  assert.equal(calls[2].request.effort, "max")
  assert.deepEqual(calls[2].request.serviceTier, { string: "fast" })
})

function makeMockToolLoopFetch({ expireRespond = false } = {}) {
  const calls = []
  let attachCount = 0
  let prewarmCount = 0
  const enc = new TextEncoder()

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      prewarmCount++
      return Response.json({
        serviceTier: body.request?.serviceTier || { null: {} },
        thread: { id: `thread-tool-${prewarmCount}`, model: body.request.model },
      })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: `turn-${prewarmCount}`, status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      if (expireRespond) {
        return Response.json({ code: 5, message: "thread not found" }, { status: 404 })
      }
      return Response.json({})
    }

    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      const tid = body.request.threadId
      if (attachCount === 1) {
        // Turn 1: emit 2 parallel dynamicToolCall serverRequests and keep stream open until client parks/aborts
        const stream = new ReadableStream({
          start(ctrl) {
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:1" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                    },
                  },
                },
              },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:2" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-2", tool: "read", arguments: { file_path: "b.py" } },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            // Stay open until aborted by settle timer
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }

      // Attach #2 on thread-tool-1: replay answered serverRequest first (must be ignored!), then emit final answer.
      // Attach on fresh fallback thread-tool-2: emit turn-2 final answer directly.
      const isFallbackThread = tid !== "thread-tool-1"
      const activeTurnId = isFallbackThread ? `turn-${prewarmCount}` : "turn-1"
      const frames = [
        ...(!isFallbackThread
          ? [
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:1" },
                      params: { threadId: tid, turnId: activeTurnId, callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                    },
                  },
                },
              },
            ]
          : []),
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: activeTurnId, itemId: "msg-2", delta: "DONE_WITH_TOOLS" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: activeTurnId, status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    return Response.json({})
  }
  return { fetchImpl, calls }
}

test("Chat Completions, Responses, and Anthropic native dynamicTools + RespondServerRequest loop", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }

  // 1. OpenAI Chat Completions streaming parallel tool_calls -> RespondServerRequest continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const chatTools = [
      { type: "function", function: { name: "write", description: "write file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
      { type: "function", function: { name: "read", description: "read file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
    ]

    const req1 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "DSH system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req1.dynamicTools.length, 2)
    assert.equal(req1.baseInstructions, "DSH system prompt")

    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"name":"write"/)
    assert.match(sse1, /"id":"exec-call-2"/)
    assert.match(sse1, /"name":"read"/)
    assert.match(sse1, /"finish_reason":"tool_calls"/)

    // Verify Prewarm sent dynamicTools, sandbox=DANGER_FULL_ACCESS, apps disabled, baseInstructions
    assert.equal(calls[0].method, RPC_METHODS.PREWARM)
    assert.equal(calls[0].request.sandbox, "SANDBOX_MODE_DANGER_FULL_ACCESS")
    assert.equal(calls[0].request.config.features.flags.apps, false)
    assert.equal(calls[0].request.dynamicTools.values.length, 2)
    assert.equal(calls[0].request.baseInstructions, "DSH system prompt")

    // Step 2: client returns tool outputs -> must hit RespondServerRequest on SAME thread without second Prewarm!
    const req2 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "DSH system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "exec-call-1", type: "function", function: { name: "write", arguments: '{"file_path":"a.py"}' } },
            { id: "exec-call-2", type: "function", function: { name: "read", arguments: '{"file_path":"b.py"}' } },
          ],
        },
        { role: "tool", tool_call_id: "exec-call-1", content: "Wrote a.py" },
        { role: "tool", tool_call_id: "exec-call-2", content: "b.py contents" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req2.toolResults.length, 2)

    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse2 = await res2.text()
    assert.match(sse2, /"content":"DONE_WITH_TOOLS"/)
    assert.match(sse2, /"finish_reason":"stop"/)
    // Only 1 Prewarm total across both turns, and 2 RespondServerRequest calls!
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const responds = calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
    assert.equal(responds.length, 2)
    assert.equal(responds[0].request.requestId, "mgr:req:1")
    assert.equal(responds[1].request.requestId, "mgr:req:2")
  }

  // 2. OpenAI Responses function_call -> function_call_output continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const req1 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: "Write a.py",
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"function_call"/)
    assert.match(sse1, /"call_id":"exec-call-1"/)
    assert.match(sse1, /event: response\.function_call_arguments\.done/)

    const req2 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: [
        { type: "function_call_output", call_id: "exec-call-1", output: "ok" },
        { type: "function_call_output", call_id: "exec-call-2", output: "ok2" },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.output_text, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 3. Anthropic Messages tool_use -> tool_result continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const req1 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Write a.py" }],
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"tool_use"/)
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"type":"input_json_delta"/)
    assert.match(sse1, /"stop_reason":"tool_use"/)

    const req2 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "Write a.py" },
        { role: "assistant", content: [{ type: "tool_use", id: "exec-call-1", name: "write", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "exec-call-1", content: "ok" },
            { type: "tool_result", tool_use_id: "exec-call-2", content: "ok2" },
          ],
        },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.stop_reason, "end_turn")
    assert.ok(json2.content.some((b) => b.type === "text" && b.text === "DONE_WITH_TOOLS"))
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 4. Expired parked thread gracefully falls back to fresh Prewarm + AddUserMessage
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch({ expireRespond: true })
    const mgr = new AeonChildSessionManager()
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]
    const req1 = parseChatRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "go" }], tools, stream: false })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const j1 = await res1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")

    const req2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [{ id: "exec-call-1", type: "function", function: { name: "write", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "exec-call-1", content: "wrote" },
      ],
      tools,
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res2.status, 200)
    const j2 = await res2.json()
    assert.equal(j2.choices[0].message.content, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 2)
  }

  // 5. Stateless multi-turn Chat Completions reuses warm thread across Turn 1 -> Turn 2 without re-Prewarm
  {
    const { fetchImpl, calls } = makeMockAsbFetch({ replyChunks: ["FIRST_REPLY"] })
    const mgr = new AeonChildSessionManager()
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]

    const turn1 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
      ],
      tools,
      stream: false,
    })
    const r1 = await executeProtocolRequest(turn1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal((await r1.json()).choices[0].message.content, "FIRST_REPLY")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)

    const turn2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
        { role: "assistant", content: "FIRST_REPLY" },
        { role: "user", content: "Create the script" },
      ],
      tools,
      stream: false,
    })
    assert.ok(turn2.conversationPrefixHash)
    const r2 = await executeProtocolRequest(turn2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(r2.status, 200)
    // Still only 1 Prewarm! Turn 2 sent only "Create the script" via AddUserMessage on the same thread.
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const addCalls = calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
    assert.equal(addCalls.length, 2)
    assert.equal(addCalls[1].request.input.values[0].text.text, "Create the script")
  }
})

test("Native Codex Desktop colliding tools alias to local__* and emit custom_tool_call for freeform apply_patch", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const calls = []
  let attachCount = 0
  const enc = new TextEncoder()

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({
        serviceTier: { string: "fast" },
        thread: { id: "thread-codex-native-1", model: body.request.model },
      })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: "turn-cn-1", status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }
    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      const tid = body.request.threadId
      if (attachCount === 1) {
        const stream = new ReadableStream({
          start(ctrl) {
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-cn-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:cn:1" },
                      params: {
                        threadId: tid,
                        turnId: "turn-cn-1",
                        callId: "exec-cn-1",
                        tool: "local__exec_command",
                        arguments: { cmd: "dir" },
                      },
                    },
                  },
                },
              },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:cn:2" },
                      params: {
                        threadId: tid,
                        turnId: "turn-cn-1",
                        callId: "exec-cn-2",
                        tool: "local__apply_patch",
                        arguments: { input: "*** Begin Patch\n*** Add File: print_numbers.py\n+print(1)\n*** End Patch" },
                      },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }
      const frames = [
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: "turn-cn-1", itemId: "msg-cn", delta: "CREATED_LOCAL_FILE" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: "turn-cn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  const mgr = new AeonChildSessionManager()
  const codexTools = [
    {
      type: "function",
      name: "exec_command",
      description: "Runs a shell command",
      parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
    },
    {
      type: "custom",
      name: "apply_patch",
      description: "Applies a freeform patch",
      format: { type: "grammar", syntax: "lark", definition: "start: /./" },
    },
    {
      type: "namespace",
      name: "collaboration",
      description: "Collab",
      tools: [
        { type: "function", name: "spawn_agent", description: "Spawn", parameters: { type: "object", properties: {} } },
      ],
    },
  ]

  const req1 = parseResponsesRequest({
    model: "codex-aeon/gpt-6.2-astra",
    instructions: "Codex native system",
    tools: codexTools,
    input: "在当前目录下创建一个Python脚本，从1打印到100。",
    stream: true,
  })
  // Colliding names must be aliased to local__* before Prewarm
  assert.equal(req1.dynamicTools[0].function.name, "local__exec_command")
  assert.equal(req1.dynamicTools[1].function.name, "local__apply_patch")
  assert.ok(req1.dynamicTools[1].function.inputSchema.properties.input)
  assert.equal(req1.dynamicTools[2].namespace.name, "local__collaboration")
  assert.match(req1.developerInstructions, /local__exec_command/)
  assert.match(req1.developerInstructions, /local__apply_patch/)

  const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const sse1 = await res1.text()
  // Un-aliased back to exact Codex native names and types!
  assert.match(sse1, /"type":"function_call".*"call_id":"exec-cn-1","name":"exec_command"/)
  assert.match(sse1, /"type":"custom_tool_call".*"call_id":"exec-cn-2","name":"apply_patch"/)
  assert.match(sse1, /event: response\.custom_tool_call_input\.delta/)
  assert.match(sse1, /event: response\.custom_tool_call_input\.done/)
  assert.match(sse1, /\*\*\* Begin Patch/)

  // Step 2: Codex returns function_call_output + custom_tool_call_output
  const req2 = parseResponsesRequest({
    model: "codex-aeon/gpt-6.2-astra",
    instructions: "Codex native system",
    tools: codexTools,
    input: [
      { type: "function_call_output", call_id: "exec-cn-1", output: "Directory empty" },
      { type: "custom_tool_call_output", call_id: "exec-cn-2", output: "Success. Added print_numbers.py" },
    ],
    stream: false,
  })
  assert.equal(req2.toolResults.length, 2)
  const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const j2 = await res2.json()
  assert.equal(j2.output_text, "CREATED_LOCAL_FILE")
  assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  assert.equal(calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST).length, 2)
})

test("AeonChildSessionManager isolates standby pool by serviceTier and reflects server downgrade", async () => {
  const { fetchImpl } = makeMockAsbFetch()
  const mgr = new AeonChildSessionManager({ maxStandby: 4 })
  const cred = { accessToken: "tok", accountId: "acct-1" }

  const a = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(a.appliedServiceTier, "fast")
  // Wait for async replenish
  await new Promise((r) => setTimeout(r, 20))

  // Acquiring default tier must NOT reuse the fast standby thread
  const b = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: null, warmPool: true, fetchImpl })
  assert.equal(b.reused, false)
  assert.equal(b.appliedServiceTier, null)

  // Acquiring fast again DOES reuse the fast standby thread
  const c = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(c.reused, true)
  assert.equal(c.appliedServiceTier, "fast")

  // Server downgrade (ultrafast -> null) is reflected in appliedServiceTier
  const d = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "ultrafast", warmPool: false, fetchImpl })
  assert.equal(d.appliedServiceTier, null)
})

test("Local gateway HTTP server serves UI, /v1/models, /v1/responses, /v1/chat/completions, /v1/messages", async () => {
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
    assert.equal(rJson.service_tier, "fast")
    assert.equal(rJson.usage.input_tokens, 100)
    assert.equal((await fetch(base + "/api/ui/diagnostics")).status, 403)
    const records = await (await fetch(base + "/api/ui/diagnostics", {
      headers: { "X-UI-Token": gw.uiToken },
    })).json()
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
    assert.match(cText, /"service_tier":"fast"/)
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
    assert.equal(probeJson.appliedServiceTier, "fast")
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
  assert.ok(Array.isArray(hooks.auth.options) && hooks.auth.options.length === 11)
  assert.ok(hooks.auth.options.some((o) => o.key === "orbit_legacy_fallback"))
  assert.ok(hooks.auth.options.some((o) => o.key === "ultrafast_mode"))
  assert.ok(hooks.auth.options.some((o) => o.key === "fast_mode"))

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].npm, "@ai-sdk/openai")
  assert.equal(Object.keys(cfg.provider["codex-aeon"].models).length, 10)
  assert.ok(cfg.provider["codex-aeon"].models["gpt-6.3-astra"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].name, "ChatGPT Dot · GPT-6.2-Astra")
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].fast, true)
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].serviceTiers, ["priority"])
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-image-2"].modalities.output, ["image"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-image-2"].fast, false)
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

test("AeonChildSessionManager isolates standby, chains, convThreads, and pendingTurns by userId and opaque token", async () => {
  const { fetchImpl } = makeMockAsbFetch()
  const mgr = new AeonChildSessionManager({ maxStandby: 4 })
  const credSeatA = { accessToken: "tok-a", accountId: "team-ws-1", userId: "user-A", email: "a@corp.com" }
  const credSeatB = { accessToken: "tok-b", accountId: "team-ws-1", userId: "user-B", email: "b@corp.com" }

  assert.notEqual(credPrincipalKey(credSeatA), credPrincipalKey(credSeatB))
  assert.notEqual(credPrincipalKey({ accessToken: "opaque-1" }), credPrincipalKey({ accessToken: "opaque-2" }))

  // 1. Standby isolation between two seats in the same Team workspace
  await mgr.acquireThread(credSeatA, { model: "gpt-6.2-sol", warmPool: true, fetchImpl })
  await new Promise((r) => setTimeout(r, 20))
  const seatBAcq = await mgr.acquireThread(credSeatB, { model: "gpt-6.2-sol", warmPool: true, fetchImpl })
  assert.equal(seatBAcq.reused, false)
  const seatAAcq = await mgr.acquireThread(credSeatA, { model: "gpt-6.2-sol", warmPool: true, fetchImpl })
  assert.equal(seatAAcq.reused, true)

  // 2. Chain (previous_response_id) isolation
  mgr.saveChain("resp_seat_a", "thread-seat-a", "gpt-6.2-sol", credSeatA)
  assert.equal(mgr.getChain("resp_seat_a", credSeatA)?.threadId, "thread-seat-a")
  assert.equal(mgr.getChain("resp_seat_a", credSeatB), null)

  // 3. Conversation thread isolation
  mgr.saveConversationThread("prefix-1", { threadId: "thread-conv-a", cred: credSeatA, model: "gpt-6.2-sol" })
  assert.equal(mgr.checkoutConversationThread(credSeatB, "prefix-1"), null)
  assert.equal(mgr.checkoutConversationThread(credSeatA, "prefix-1")?.threadId, "thread-conv-a")

  // 4. Pending tool turn isolation
  mgr.registerPendingToolCalls({
    cred: credSeatA,
    threadId: "thread-tool-a",
    turnId: "turn-1",
    model: "gpt-6.2-sol",
    calls: [{ callId: "call-shared", requestId: "req-1", name: "read" }],
  })
  assert.equal(mgr.matchPendingToolResults(credSeatB, [{ callId: "call-shared", content: "hi" }]), null)
  assert.equal(mgr.matchPendingToolResults(credSeatA, [{ callId: "call-shared", content: "hi" }])?.threadId, "thread-tool-a")
})

test("executeProtocolRequest recovers from 403 thread access denied on stale standby, chained thread, and restricted workspace sandbox", async () => {
  const cred = { accessToken: "tok", accountId: "acct-ws-1", userId: "user-1", plan: "enterprise" }
  const enc = new TextEncoder()

  function makeAttachStream(threadId, replyText) {
    const frames = [
      { result: { notification: { turnStarted: { params: { threadId, turn: { id: "turn-ok" } } } } } },
      { result: { notification: { itemAgentMessageDelta: { params: { threadId, turnId: "turn-ok", itemId: "msg-1", delta: replyText } } } } },
      { result: { notification: { turnCompleted: { params: { threadId, turn: { id: "turn-ok", status: "TURN_STATUS_COMPLETED" } } } } } },
    ]
    return new Response(
      new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      }),
      { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
    )
  }

  // Case A: Stale standby thread fails AddUserMessage with HTTP 403 -> retries fresh Prewarm and succeeds
  {
    const mgr = new AeonChildSessionManager({ maxStandby: 4 })
    const key = mgr._key(cred, "gpt-6.2-sol", undefined, "")
    mgr.standby.push({ key, threadId: "thread-stale-403", appliedServiceTier: null, createdAt: Date.now() })

    const calls = []
    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body)
      calls.push({ method: body.method, request: body.request })
      if (body.method === RPC_METHODS.PREWARM) {
        return Response.json({ thread: { id: "thread-fresh-ok", model: body.request.model } })
      }
      if (body.method === RPC_METHODS.ATTACH) {
        return makeAttachStream(body.request.threadId, "RECOVERED_STANDBY")
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        if (body.request.threadId === "thread-stale-403") {
          return Response.json({ code: 7, message: "thread access denied" }, { status: 403 })
        }
        return Response.json({ turn: { id: "turn-ok" } })
      }
      return Response.json({})
    }

    const req = parseResponsesRequest({ model: "gpt-6.2-sol", input: "hello", stream: false })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: true })
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.output_text, "RECOVERED_STANDBY")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).length, 2)
  }

  // Case B: Chained previous_response_id thread fails AddUserMessage with HTTP 403 -> deletes chain, retries fresh Prewarm
  {
    const mgr = new AeonChildSessionManager()
    mgr.saveChain("resp_old_chain", "thread-denied-chain", "gpt-6.2-sol", cred)

    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body)
      if (body.method === RPC_METHODS.RESUME) {
        return Response.json({ ok: true })
      }
      if (body.method === RPC_METHODS.PREWARM) {
        return Response.json({ thread: { id: "thread-fresh-chain", model: body.request.model } })
      }
      if (body.method === RPC_METHODS.ATTACH) {
        return makeAttachStream(body.request.threadId, "RECOVERED_CHAIN")
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        if (body.request.threadId === "thread-denied-chain") {
          return Response.json({ code: 7, message: "thread access denied" }, { status: 403 })
        }
        return Response.json({ turn: { id: "turn-ok" } })
      }
      return Response.json({})
    }

    const req = parseResponsesRequest({ model: "gpt-6.2-sol", previous_response_id: "resp_old_chain", input: "next", stream: false })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.output_text, "RECOVERED_CHAIN")
    assert.equal(mgr.getChain("resp_old_chain", cred), null)
  }

  // Case C: Brand-new Prewarm with DANGER_FULL_ACCESS fails AddUserMessage with 403 -> retries without sandbox/approvalPolicy overrides
  {
    const mgr = new AeonChildSessionManager()
    const prewarmReqs = []
    let preCount = 0
    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body)
      if (body.method === RPC_METHODS.PREWARM) {
        preCount++
        prewarmReqs.push(body.request)
        return Response.json({ thread: { id: `thread-policy-${preCount}`, model: body.request.model } })
      }
      if (body.method === RPC_METHODS.ATTACH) {
        return makeAttachStream(body.request.threadId, "RECOVERED_POLICY")
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        if (body.request.threadId === "thread-policy-1") {
          return Response.json({ code: 7, message: "thread access denied" }, { status: 403 })
        }
        return Response.json({ turn: { id: "turn-ok" } })
      }
      return Response.json({})
    }

    const req = parseResponsesRequest({ model: "gpt-6.2-sol", input: "hi", stream: false })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.output_text, "RECOVERED_POLICY")
    assert.equal(prewarmReqs.length, 2)
    assert.equal(prewarmReqs[0].sandbox, "SANDBOX_MODE_DANGER_FULL_ACCESS")
    assert.equal(prewarmReqs[1].sandbox, undefined)
    assert.equal(prewarmReqs[1].approvalPolicy, undefined)
  }

  // Case D: Persistent 403 even after relaxed retry surfaces diagnostic accountId & plan context
  {
    const mgr = new AeonChildSessionManager()
    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body)
      if (body.method === RPC_METHODS.PREWARM) {
        return Response.json({ thread: { id: "thread-always-403", model: body.request.model } })
      }
      if (body.method === RPC_METHODS.ATTACH) {
        return makeAttachStream(body.request.threadId, "NEVER")
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        return Response.json({ code: 7, message: "thread access denied" }, { status: 403 })
      }
      return Response.json({})
    }

    const req = parseResponsesRequest({ model: "gpt-6.2-sol", input: "hi", stream: false })
    await assert.rejects(
      () => executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false }),
      (err) => {
        assert.equal(err.httpStatus, 403)
        assert.match(err.message, /ThreadService\/AddUserMessage failed \(HTTP 403\): thread access denied/)
        assert.match(err.message, /accountId=acct-ws-1/)
        assert.match(err.message, /plan=enterprise/)
        return true
      },
    )
  }
})

test("ContextWindowExceeded maps to protocol-standard compaction errors, deduplicates developerInstructions, and recovers full convThreads", async () => {
  const cred = { accessToken: "tok", accountId: "acct-ctx-1", userId: "user-ctx-1" }
  const enc = new TextEncoder()
  const overflowMsg = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."

  assert.equal(isContextWindowExceededError(overflowMsg), true)
  assert.equal(isContextWindowExceededError("arbitrary error", "contextWindowExceeded"), true)
  assert.equal(classifyProtocolError("responses", new Error(overflowMsg)).code, "context_length_exceeded")
  assert.equal(classifyProtocolError("anthropic", new Error(overflowMsg)).type, "invalid_request_error")
  assert.match(classifyProtocolError("anthropic", new Error(overflowMsg)).message, /prompt is too long/i)

  function makeOverflowFetch({ failThreadIds = null, replyOnOk = "FRESH_OK" } = {}) {
    let preCount = 0
    const calls = []
    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body)
      calls.push({ method: body.method, request: body.request })
      if (body.method === RPC_METHODS.PREWARM) {
        preCount++
        return Response.json({ thread: { id: `thread-ctx-${preCount}`, model: body.request.model } })
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        const shouldOverflow = failThreadIds ? failThreadIds.has(body.request.threadId) : true
        return Response.json({ turn: { id: shouldOverflow ? "turn-ovf" : "turn-ok" } })
      }
      if (body.method === RPC_METHODS.ATTACH) {
        const tid = body.request.threadId
        const shouldOverflow = failThreadIds ? failThreadIds.has(tid) : true
        const frames = shouldOverflow
          ? [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-ovf" } } } } } },
              {
                result: {
                  notification: {
                    turnCompleted: {
                      params: {
                        threadId: tid,
                        turn: {
                          id: "turn-ovf",
                          status: "TURN_STATUS_FAILED",
                          error: { message: overflowMsg, codexErrorInfo: "contextWindowExceeded" },
                        },
                      },
                    },
                  },
                },
              },
            ]
          : [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-ok" } } } } } },
              { result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: "turn-ok", itemId: "m1", delta: replyOnOk } } } } },
              { result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: "turn-ok", status: "TURN_STATUS_COMPLETED" } } } } } },
            ]
        return new Response(
          new ReadableStream({
            start(ctrl) {
              for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
              ctrl.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        )
      }
      return Response.json({})
    }
    return { fetchImpl, calls }
  }

  // 1. Responses streaming emits response.failed + error with code=context_length_exceeded and clears dead chain
  {
    const { fetchImpl, calls } = makeOverflowFetch()
    const mgr = new AeonChildSessionManager()
    mgr.saveChain("resp_full_chain", "thread-full-1", "gpt-6.2-astra", cred)
    const req = parseResponsesRequest({
      model: "gpt-6.2-astra",
      previous_response_id: "resp_full_chain",
      input: [
        { role: "developer", content: "Dev rules" },
        { role: "user", content: "huge prompt" },
      ],
      stream: true,
    })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse = await res.text()
    assert.match(sse, /event: response\.failed/)
    assert.match(sse, /"status":"failed"/)
    assert.match(sse, /"code":"context_length_exceeded"/)
    assert.equal(mgr.getChain("resp_full_chain", cred), null)
    // Explicitly chained turn is allowed to forward updated developerInstructions
    assert.equal(calls.find((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).request.developerInstructions, "Dev rules")
  }

  // 2. Fresh Prewarm does NOT duplicate developerInstructions onto AddUserMessage, and non-stream maps to HTTP 400
  {
    const { fetchImpl, calls } = makeOverflowFetch()
    const mgr = new AeonChildSessionManager()
    const req = parseResponsesRequest({
      model: "gpt-6.2-astra",
      input: [
        { role: "developer", content: "Large dev prompt" },
        { role: "user", content: "hi" },
      ],
      stream: false,
    })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res.status, 400)
    const j = await res.json()
    assert.equal(j.error.code, "context_length_exceeded")
    assert.equal(j.error.type, "invalid_request_error")
    assert.equal(calls.find((c) => c.method === RPC_METHODS.PREWARM).request.developerInstructions, "Large dev prompt")
    assert.equal(calls.find((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).request.developerInstructions, undefined)
  }

  // 3. Anthropic streaming & non-streaming emit invalid_request_error + "prompt is too long"
  {
    const { fetchImpl } = makeOverflowFetch()
    const reqStream = parseAnthropicRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "big" }], stream: true })
    const resStream = await executeProtocolRequest(reqStream, cred, { fetchImpl, sessionManager: new AeonChildSessionManager(), warmPool: false })
    const sse = await resStream.text()
    assert.match(sse, /"type":"invalid_request_error"/)
    assert.match(sse, /prompt is too long/i)

    const reqJson = parseAnthropicRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "big" }], stream: false })
    const resJson = await executeProtocolRequest(reqJson, cred, { fetchImpl, sessionManager: new AeonChildSessionManager(), warmPool: false })
    assert.equal(resJson.status, 400)
    const j = await resJson.json()
    assert.equal(j.error.type, "invalid_request_error")
    assert.match(j.error.message, /prompt is too long/i)
  }

  // 4. Reused convThread that overflows before emitting output cleanly recovers on a fresh Prewarm
  {
    const { fetchImpl, calls } = makeOverflowFetch({ failThreadIds: new Set(["thread-bloated-conv"]), replyOnOk: "CLEAN_RECOVERY" })
    const mgr = new AeonChildSessionManager()
    const turn2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "first" },
        { role: "assistant", content: "reply1" },
        { role: "user", content: "second" },
      ],
      stream: false,
    })
    assert.ok(turn2.conversationPrefixHash)
    mgr.saveConversationThread(turn2.conversationPrefixHash, {
      threadId: "thread-bloated-conv",
      cred,
      model: "gpt-6.2-astra",
    })
    const res = await executeProtocolRequest(turn2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.choices[0].message.content, "CLEAN_RECOVERY")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }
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

test("872K max context window: normalizeModelContextWindow, buildModelsListResponse, and Prewarm config override", async () => {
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
  const cred = { accessToken: makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), accountId: "acct-schema", userId: "u-schema" }
  const res = await executeProtocolRequest(parsed, cred, {
    fetchImpl: async () => {
      throw new Error("should not call upstream on invalid_json_schema")
    },
  })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "invalid_json_schema")
})

test("Native Codex image generation & editing: /v1/images/generations and /v1/images/edits via direct Codex backend", async () => {
  assert.equal(isImageGenerationModel("gpt-image-2"), true)
  assert.equal(isImageGenerationModel("codex-aeon/gpt-image-2-codex"), true)
  assert.equal(isImageGenerationModel("gpt-6.2-astra"), false)

  const png1x1B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const seenUrls = []
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    seenUrls.push(u)
    if (u === CHATGPT_CODEX_IMAGES_GEN_URL || u === CHATGPT_CODEX_IMAGES_EDIT_URL) {
      return Response.json({
        created: Math.floor(Date.now() / 1000),
        model: "gpt-image-2-codex",
        data: [{ b64_json: png1x1B64, revised_prompt: "a crisp red dot" }],
        usage: { input_tokens: 12, output_tokens: 100, total_tokens: 112 },
      })
    }
    throw new Error(`Unexpected upstream URL: ${u}`)
  }

  const jwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-img" } })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-img-"))
  const gw = createDotGateway({ port: 0, statePath: path.join(tmpDir, "state.json"), fetchImpl })
  gw.store.update({ upstreamAuth: { accessToken: jwt, accountId: "acct-img", source: "manual" } })
  await new Promise((r) => gw.server.listen(0, "127.0.0.1", r))
  try {
    const port = gw.server.address().port
    const key = gw.store.activeCallerKey()

    const genRes = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "gpt-image-2", prompt: "a red dot", size: "1024x1024" }),
    })
    assert.equal(genRes.status, 200)
    const genJson = await genRes.json()
    assert.equal(genJson.data?.[0]?.b64_json, png1x1B64)
    assert.ok(seenUrls.includes(CHATGPT_CODEX_IMAGES_GEN_URL))

    const editRes = await fetch(`http://127.0.0.1:${port}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "gpt-image-2",
        prompt: "turn it blue",
        image: `data:image/png;base64,${png1x1B64}`,
      }),
    })
    assert.equal(editRes.status, 200)
    const editJson = await editRes.json()
    assert.equal(editJson.data?.[0]?.b64_json, png1x1B64)
    assert.ok(seenUrls.includes(CHATGPT_CODEX_IMAGES_EDIT_URL))

    const modelsRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
    })
    assert.equal(modelsRes.status, 200)
    const modelsJson = await modelsRes.json()
    const imgModel = modelsJson.data.find((m) => m.id === "gpt-image-2")
    assert.ok(imgModel)
    assert.equal(imgModel.type, "image")
    assert.deepEqual(imgModel.output_modalities, ["image"])
  } finally {
    gw.server.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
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
    await diagnose(String(i), parsed, "Aeon", "high", null, () => Response.json({}))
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
