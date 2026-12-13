import crypto from "node:crypto"
import {
  ASB_GRPC_URL,
  CHATGPT_CODEX_IMAGES_EDIT_URL,
  CHATGPT_CODEX_IMAGES_GEN_URL,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_IMAGE_MODEL_ID,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_TOOL_OUTPUT_CHARS,
  RPC_METHODS,
  VALID_EFFORTS,
  modelEfforts,
  clampEffortForModel,
  getMaxModelContextWindow,
  normalizeEffort,
  normalizeModelContextWindow,
  normalizeServiceTier,
} from "./constants.mjs"
import { extractTokenMeta, sanitizeUpstreamAccountId } from "./auth.mjs"

export function credPrincipalKey(cred) {
  if (!cred || typeof cred !== "object") return "anon"
  const meta = extractTokenMeta(cred.accessToken, cred.idToken, cred.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred.accountId)
  const userId = String(cred.userId || meta.userId || "").trim()
  const email = String(cred.email || meta.email || "").trim().toLowerCase()
  if (userId) {
    return `u:${accountId}\0${userId}`
  }
  if (accountId || email) {
    return `a:${accountId}\0${email}`
  }
  const tok = String(cred.accessToken || "").trim()
  if (!tok) return "empty"
  return `tok:${crypto.createHash("sha256").update(tok).digest("hex").slice(0, 16)}`
}

export function isThreadAccessOrMissingError(err) {
  if (!err) return false
  const status = Number(err.httpStatus || 0)
  if (status === 403 || status === 404) return true
  const msg = String(err.message || "").toLowerCase()
  return (
    msg.includes("thread access denied") ||
    msg.includes("thread not found") ||
    msg.includes("is archived") ||
    msg.includes("unknown thread")
  )
}

export function extractCodexErrorInfo(errObj) {
  if (!errObj || typeof errObj !== "object") return ""
  const info = errObj.codexErrorInfo ?? errObj.codex_error_info ?? errObj.errorInfo
  if (typeof info === "string") return info
  if (info && typeof info === "object") {
    if (typeof info.string === "string" && info.string.trim()) return info.string.trim()
    const keys = Object.keys(info)
    if (keys.length > 0) return keys[0]
  }
  return ""
}

function inferHttpStatusFromErrorMeta(type, code) {
  const t = String(type || "").toLowerCase()
  const c = String(code || "").toLowerCase()
  if (
    t === "invalid_request_error" ||
    c === "invalid_json_schema" ||
    c === "invalid_value" ||
    c === "missing_required_parameter" ||
    c === "invalid_function_parameters" ||
    c === "context_length_exceeded"
  ) {
    return 400
  }
  if (t === "authentication_error" || c === "invalid_api_key" || c === "token_revoked") return 401
  if (t === "permission_error" || c === "permission_denied") return 403
  if (t === "not_found_error" || c === "not_found") return 404
  if (t === "rate_limit_error" || c === "rate_limit_exceeded") return 429
  if (t === "overloaded_error" || c === "server_overloaded") return 503
  return undefined
}

function tryParseEmbeddedJsonObject(raw) {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

/**
 * Unwraps OpenAI-style JSON error envelopes that Codex Cloud ASB serializes inside
 * notification.error / turn.error.message strings, preserving HTTP status, type, code, param, and message.
 */
export function parseEmbeddedUpstreamError(errOrMsg) {
  const candidates = []
  if (typeof errOrMsg === "string") {
    candidates.push(errOrMsg)
  } else if (errOrMsg && typeof errOrMsg === "object") {
    if (typeof errOrMsg.message === "string") candidates.push(errOrMsg.message)
    if (typeof errOrMsg.body === "string") candidates.push(errOrMsg.body)
    if (errOrMsg.body && typeof errOrMsg.body === "object") {
      if (typeof errOrMsg.body.error?.message === "string") candidates.push(errOrMsg.body.error.message)
      if (typeof errOrMsg.body.message === "string") candidates.push(errOrMsg.body.message)
      if (errOrMsg.body.error && typeof errOrMsg.body.error === "object") candidates.push(errOrMsg.body)
    }
    if (errOrMsg.error && typeof errOrMsg.error === "object") {
      if (typeof errOrMsg.error.message === "string") candidates.push(errOrMsg.error.message)
      candidates.push(errOrMsg)
    }
  }

  for (const cand of candidates) {
    const obj = typeof cand === "string" ? tryParseEmbeddedJsonObject(cand) : cand
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue
    const inner = obj.error && typeof obj.error === "object" && !Array.isArray(obj.error) ? obj.error : obj
    const rawStatus = Number(obj.status ?? obj.httpStatus ?? inner.status ?? inner.httpStatus ?? 0)
    const type =
      typeof inner.type === "string" && inner.type && inner.type !== "error"
        ? inner.type
        : typeof obj.type === "string" && obj.type && obj.type !== "error"
          ? obj.type
          : ""
    const code =
      typeof inner.code === "string" && inner.code
        ? inner.code
        : typeof obj.code === "string" && obj.code
          ? obj.code
          : ""
    const param =
      typeof inner.param === "string" && inner.param
        ? inner.param
        : typeof obj.param === "string" && obj.param
          ? obj.param
          : ""
    const message =
      typeof inner.message === "string" && inner.message
        ? inner.message
        : typeof obj.message === "string" && obj.message
          ? obj.message
          : ""
    const explicitStatus =
      Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined
    const inferredStatus = explicitStatus ?? inferHttpStatusFromErrorMeta(type, code)
    if (explicitStatus || type || code || param) {
      return {
        httpStatus: inferredStatus,
        type: type || undefined,
        code: code || undefined,
        param: param || undefined,
        message: message || undefined,
      }
    }
  }
  return null
}

export function isContextWindowExceededError(errOrMsg, codexErrorInfo = "") {
  if (errOrMsg && typeof errOrMsg === "object") {
    if (errOrMsg.contextWindowExceeded === true) return true
    if (Number(errOrMsg.httpStatus || 0) === 413) return true
  }
  const info = String(
    codexErrorInfo ||
      (errOrMsg && typeof errOrMsg === "object"
        ? errOrMsg.codexErrorInfo || extractCodexErrorInfo(errOrMsg.body?.error || errOrMsg.body)
        : "") ||
      "",
  )
    .toLowerCase()
    .replace(/^codex_error_info_string_/, "")
  if (
    info === "contextwindowexceeded" ||
    info === "context_window_exceeded" ||
    info === "context_length_exceeded" ||
    info === "model_context_window_exceeded" ||
    info === "modelcontextwindowexceeded" ||
    info === "input_too_long" ||
    info === "prompt_too_long" ||
    info === "payload_too_large" ||
    info === "request_too_large" ||
    info === "websocket_message_too_large"
  ) {
    return true
  }
  const parts = []
  if (typeof errOrMsg === "string") {
    parts.push(errOrMsg)
  } else if (errOrMsg && typeof errOrMsg === "object") {
    if (errOrMsg.message) parts.push(String(errOrMsg.message))
    if (errOrMsg.additionalDetails) parts.push(String(errOrMsg.additionalDetails))
    if (errOrMsg.body && typeof errOrMsg.body === "string") {
      parts.push(errOrMsg.body.slice(0, 1000))
    } else if (errOrMsg.body && typeof errOrMsg.body === "object") {
      if (errOrMsg.body.message) parts.push(String(errOrMsg.body.message))
      if (errOrMsg.body.additionalDetails) parts.push(String(errOrMsg.body.additionalDetails))
      if (errOrMsg.body.error?.message) parts.push(String(errOrMsg.body.error.message))
      if (errOrMsg.body.error?.additionalDetails) parts.push(String(errOrMsg.body.error.additionalDetails))
    }
  }
  const msg = parts.join(" ").toLowerCase()
  return (
    msg.includes("ran out of room in the model's context window") ||
    msg.includes("context_length_exceeded") ||
    msg.includes("context_window_exceeded") ||
    msg.includes("model_context_window_exceeded") ||
    msg.includes("context window exceeded") ||
    msg.includes("maximum context length") ||
    msg.includes("exceeds the context window") ||
    /exceeds[^.\n]{0,40}context\s*(window|length|limit)/i.test(msg) ||
    /context\s*(window\s*)?is\s*full/i.test(msg) ||
    msg.includes("prompt is too long") ||
    msg.includes("input is too long") ||
    msg.includes("input_too_long") ||
    msg.includes("prompt_too_long") ||
    msg.includes("too many tokens") ||
    msg.includes("payload_too_large") ||
    msg.includes("request_too_large") ||
    msg.includes("websocket_message_too_large") ||
    msg.includes("payload too large") ||
    msg.includes("message too large") ||
    msg.includes("received message larger than max")
  )
}

export class AsbRpcError extends Error {
  constructor(
    message,
    { code, httpStatus, body, signIn, codexErrorInfo, contextWindowExceeded, retryAfter, errorType, errorCode, param } = {},
  ) {
    super(message)
    this.name = "AsbRpcError"
    const embedded = parseEmbeddedUpstreamError({ message, body })
    this.code = code
    this.httpStatus = httpStatus ?? embedded?.httpStatus
    this.body = body
    if (signIn) this.signIn = signIn
    if (codexErrorInfo) this.codexErrorInfo = codexErrorInfo
    if (retryAfter) this.retryAfter = String(retryAfter)
    const resolvedType = errorType || embedded?.type
    const resolvedCode = errorCode || embedded?.code
    const resolvedParam = param || embedded?.param
    if (resolvedType) this.errorType = String(resolvedType)
    if (resolvedCode) this.errorCode = String(resolvedCode)
    if (resolvedParam) this.param = String(resolvedParam)
    if (
      contextWindowExceeded ||
      isContextWindowExceededError({ message, httpStatus: this.httpStatus, body, codexErrorInfo }, codexErrorInfo)
    ) {
      this.contextWindowExceeded = true
    }
  }
}

export function buildAsbHeaders(cred, accept = "application/json") {
  if (!cred?.accessToken) {
    const err = new Error("ChatGPT Dot is not signed in (missing ChatGPT access_token)")
    err.signIn = "expired"
    throw err
  }
  const meta = extractTokenMeta(cred.accessToken, cred.idToken, cred.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred.accountId)
  const isFedramp = cred.isFedramp === true || meta.isFedramp === true
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  }
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId
  }
  if (isFedramp) {
    headers["X-OpenAI-Fedramp"] = "true"
  }
  return headers
}

function mapGrpcCodeToHttpStatus(grpcCode) {
  if (typeof grpcCode === "number") {
    if (grpcCode === 3) return 400
    if (grpcCode === 5) return 404
    if (grpcCode === 7) return 403
    if (grpcCode === 8) return 429
    if (grpcCode === 14) return 503
    if (grpcCode === 16) return 401
    return 502
  }
  const s = String(grpcCode || "").toUpperCase()
  if (s === "INVALID_ARGUMENT") return 400
  if (s === "NOT_FOUND") return 404
  if (s === "PERMISSION_DENIED") return 403
  if (s === "RESOURCE_EXHAUSTED") return 429
  if (s === "UNAVAILABLE") return 503
  if (s === "UNAUTHENTICATED") return 401
  return 502
}

export async function callAsbUnary(method, request, cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await fetchImpl(grpcUrl, {
    method: "POST",
    headers: buildAsbHeaders(cred, "application/json"),
    body: JSON.stringify({ method, request: request ?? {} }),
    signal,
    redirect: "error",
  })

  const rawText = await res.text()
  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : {}
  } catch {
    parsed = null
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.detail || parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`
    const signIn = res.status === 401 ? "expired" : undefined
    const retryAfter = res.headers?.get?.("retry-after") || ""
    const codexErrorInfo = extractCodexErrorInfo(parsed?.error || parsed)
    throw new AsbRpcError(`ASB ${method} failed (HTTP ${res.status}): ${msg}`, {
      code: parsed?.code,
      httpStatus: res.status,
      body: parsed ?? rawText,
      signIn,
      codexErrorInfo,
      retryAfter,
    })
  }

  if (
    parsed &&
    typeof parsed === "object" &&
    "code" in parsed &&
    parsed.code !== 0 &&
    parsed.code !== "OK" &&
    parsed.code !== null &&
    parsed.code !== undefined &&
    "message" in parsed &&
    !("thread" in parsed) &&
    !("data" in parsed)
  ) {
    const mappedStatus = mapGrpcCodeToHttpStatus(parsed.code)
    const signIn = mappedStatus === 401 ? "expired" : undefined
    const codexErrorInfo = extractCodexErrorInfo(parsed?.error || parsed)
    throw new AsbRpcError(`ASB ${method} RPC error (${parsed.code}): ${parsed.message}`, {
      code: parsed.code,
      httpStatus: mappedStatus,
      body: parsed,
      signIn,
      codexErrorInfo,
    })
  }

  return parsed ?? {}
}

export async function listLiveModels(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_MODELS, { limit: 100 }, cred, { fetchImpl, signal, grpcUrl })
  const values = res?.data?.values
  if (!Array.isArray(values) || values.length === 0) return []

  const defaultsById = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))
  return values
    .filter((m) => m && !m.hidden && (m.id || m.model))
    .map((m) => {
      const id = String(m.id || m.model)
      const fallback = defaultsById.get(id)
      const displayName = String(m.displayName || fallback?.displayName || id)
      const efforts = Array.isArray(m.supportedReasoningEfforts?.values)
        ? [
            ...new Set(
              m.supportedReasoningEfforts.values
                .map((e) => String(e?.reasoningEffort || "").trim().toLowerCase())
                .filter((x) => VALID_EFFORTS.includes(x)),
            ),
          ]
        : fallback?.efforts || ["low", "medium", "high", "xhigh", "max"]
      const modalities = Array.isArray(m.inputModalities?.values) ? m.inputModalities.values : null
      const image = modalities ? modalities.some((x) => String(x).includes("IMAGE")) : (fallback?.image ?? true)
      const additionalTierList = Array.isArray(m.additionalSpeedTiers?.values)
        ? m.additionalSpeedTiers.values
        : Array.isArray(m.additionalSpeedTiers)
          ? m.additionalSpeedTiers
          : []
      const serviceTierList = Array.isArray(m.serviceTiers?.values)
        ? m.serviceTiers.values
        : Array.isArray(m.serviceTiers)
          ? m.serviceTiers
          : []
      const rawTiers = [
        ...additionalTierList.map((t) => (typeof t === "string" ? t : t?.id)),
        ...serviceTierList.map((t) => (typeof t === "string" ? t : t?.id)),
      ]
      const serviceTiers = [...new Set(rawTiers.map((t) => normalizeServiceTier(t, null)).filter(Boolean))]
      const familyMatch = id.match(/^gpt-([0-9]+(?:\.[0-9]+)?)/i)
      const liveContext = Number(m.contextWindow || m.context_window || m.maxContextTokens || 0)
      const liveOutput = Number(m.maxOutputTokens || m.max_output_tokens || 0)
      return {
        id,
        displayName,
        name: `${DISPLAY_PREFIX}${displayName}`,
        description: String(m.description || ""),
        context: liveContext > 0 ? liveContext : (fallback?.context || 272000),
        maxContext: Number(m.maxContextWindow || m.max_context_window || 0) || fallback?.maxContext || MAX_MODEL_CONTEXT_WINDOW,
        output: liveOutput > 0 ? liveOutput : (fallback?.output || 128000),
        efforts: modelEfforts(id, efforts),
        defaultEffort: normalizeEffort(m.defaultReasoningEffort, fallback?.defaultEffort || "medium"),
        serviceTiers: serviceTiers.length ? serviceTiers : ["fast"],
        family: fallback?.family || (familyMatch ? familyMatch[1] : "other"),
        latest: fallback?.latest ?? false,
        image,
      }
    })
}

export async function readAccountRateLimits(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.READ_RATE_LIMITS, {}, cred, { fetchImpl, signal, grpcUrl })
  const rl = res?.rateLimits || res?.rateLimitsByLimitId?.values?.codex || null
  if (!rl) return null
  return rl
}

export async function readWhamUsage(cred, { fetchImpl = fetch, signal } = {}) {
  const meta = extractTokenMeta(cred?.accessToken, cred?.idToken, cred?.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred?.accountId)
  const isFedramp = cred?.isFedramp === true || meta.isFedramp === true
  const res = await fetchImpl(CHATGPT_WHAM_USAGE_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${cred.accessToken}`,
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
      ...(isFedramp ? { "X-OpenAI-Fedramp": "true" } : {}),
      originator: CODEX_ORIGINATOR,
      "User-Agent": CODEX_USER_AGENT,
    },
    signal,
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export async function listThreads(cred, { limit = 20, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_THREADS, { limit }, cred, { fetchImpl, signal, grpcUrl })
  if (Array.isArray(res?.data?.values)) return res.data.values
  if (Array.isArray(res?.data)) return res.data
  return []
}

export function extractServerRequestId(idObj) {
  if (typeof idObj === "string") return idObj
  if (idObj && typeof idObj === "object") {
    if (typeof idObj.string === "string" && idObj.string) return idObj.string
    if (idObj.integer !== undefined && idObj.integer !== null) return String(idObj.integer)
  }
  return ""
}

export function sanitizeToolCallId(raw) {
  const s = String(raw || "").trim()
  if (!s) return `call_${crypto.randomBytes(12).toString("hex")}`
  const cleaned = s.replace(/[^a-zA-Z0-9_-]/g, "_")
  return cleaned.slice(0, 128) || `call_${crypto.randomBytes(12).toString("hex")}`
}

export function truncateTextHeadTail(text, maxChars) {
  const s = typeof text === "string" ? text : String(text ?? "")
  const cap = Number(maxChars || 0)
  if (!cap || cap <= 0 || s.length <= cap) return s
  const markerTpl = (omitted) => `\n...[truncated ${omitted} chars of ${s.length} total]...\n`
  const estMarkerLen = markerTpl(s.length).length
  if (cap <= estMarkerLen + 32) {
    return s.slice(0, cap)
  }
  const budget = cap - estMarkerLen
  const headLen = Math.floor(budget * 0.6)
  const tailLen = Math.max(0, budget - headLen)
  const omitted = s.length - headLen - tailLen
  return `${s.slice(0, headLen)}${markerTpl(omitted)}${tailLen > 0 ? s.slice(s.length - tailLen) : ""}`
}

export function normalizeToolOutputItems(content, { maxChars = MAX_TOOL_OUTPUT_CHARS } = {}) {
  const items = []
  if (typeof content === "string") {
    items.push({ inputText: { text: truncateTextHeadTail(content, maxChars) } })
    return items
  }
  if (Array.isArray(content)) {
    const texts = []
    for (const part of content) {
      if (!part) continue
      if (typeof part === "string") {
        texts.push(part)
      } else if (typeof part.text === "string" && (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        texts.push(part.text)
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "input_image" && part.image_url) {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
        const mt = part.source.media_type || "image/png"
        items.push({ inputImage: { imageUrl: `data:${mt};base64,${part.source.data}` } })
      } else {
        texts.push(JSON.stringify(part))
      }
    }
    if (texts.length > 0) {
      items.unshift({ inputText: { text: truncateTextHeadTail(texts.join("\n"), maxChars) } })
    }
  } else if (content && typeof content === "object") {
    if (content.type === "image_url") {
      const url = typeof content.image_url === "string" ? content.image_url : content.image_url?.url
      if (url) items.push({ inputImage: { imageUrl: url } })
    } else if (content.type === "input_image" && content.image_url) {
      const url = typeof content.image_url === "string" ? content.image_url : content.image_url?.url
      if (url) items.push({ inputImage: { imageUrl: url } })
    } else if (content.type === "image" && content.source?.type === "base64" && content.source?.data) {
      const mt = content.source.media_type || "image/png"
      items.push({ inputImage: { imageUrl: `data:${mt};base64,${content.source.data}` } })
    } else {
      items.push({ inputText: { text: truncateTextHeadTail(JSON.stringify(content), maxChars) } })
    }
  } else if (content !== null && content !== undefined) {
    items.push({ inputText: { text: truncateTextHeadTail(JSON.stringify(content), maxChars) } })
  }
  if (items.length === 0) {
    items.push({ inputText: { text: "" } })
  }
  return items
}

export async function respondDynamicToolCall(
  cred,
  { threadId, requestId, content, success = true, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  return callAsbUnary(
    RPC_METHODS.RESPOND_SERVER_REQUEST,
    {
      threadId,
      requestId: String(requestId),
      result: {
        dynamicToolCallResponse: {
          contentItems: { values: normalizeToolOutputItems(content) },
          success: Boolean(success),
        },
      },
    },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function rejectServerRequest(
  cred,
  { threadId, requestId, message = "Unsupported server request in stateless proxy", code = -32601, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  if (!threadId || !requestId) return
  try {
    await callAsbUnary(
      RPC_METHODS.RESPOND_SERVER_REQUEST,
      {
        threadId,
        requestId: String(requestId),
        error: { code, message },
      },
      cred,
      { fetchImpl, signal, grpcUrl },
    )
  } catch {
    // Best-effort rejection to avoid turn deadlock.
  }
}

export async function prewarmAeonChild(
  cred,
  {
    model = "gpt-6.2-sol",
    serviceTier,
    modelContextWindow = null,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    sandbox = "SANDBOX_MODE_DANGER_FULL_ACCESS",
    approvalPolicy = "ASK_FOR_APPROVAL_STRING_NEVER",
    disableApps = true,
    ephemeral = true,
    threadSource = "aeon_child",
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
  } = {},
) {
  const tier = normalizeServiceTier(serviceTier, null)
  const ctxWindow = normalizeModelContextWindow(modelContextWindow, null)
  const req = {
    ephemeral,
    threadSource,
    model,
    deferredEnvironment: true,
    enableTokenUsageProjection: true,
  }
  if (tier) req.serviceTier = { string: tier }
  if (sandbox) req.sandbox = sandbox
  if (approvalPolicy) req.approvalPolicy = { string: approvalPolicy }
  const cfg = {}
  if (disableApps) {
    cfg.features = { flags: { apps: false } }
  }
  if (ctxWindow) {
    cfg.model_context_window = Math.min(ctxWindow, getMaxModelContextWindow(model))
  }
  if (Object.keys(cfg).length > 0) {
    req.config = cfg
  }
  if (Array.isArray(dynamicTools) && dynamicTools.length > 0) {
    req.dynamicTools = { values: dynamicTools }
  }
  if (developerInstructions) req.developerInstructions = String(developerInstructions)
  if (baseInstructions) req.baseInstructions = String(baseInstructions)

  const res = await callAsbUnary(RPC_METHODS.PREWARM, req, cred, { fetchImpl, signal, grpcUrl })
  const threadId = res?.thread?.id
  if (!threadId) {
    throw new AsbRpcError("ASB ThreadService/Prewarm returned no thread.id", { body: res })
  }
  let appliedServiceTier = tier
  if (res?.serviceTier && typeof res.serviceTier === "object") {
    if (typeof res.serviceTier.string === "string" && res.serviceTier.string.trim()) {
      appliedServiceTier = normalizeServiceTier(res.serviceTier.string, null)
    } else if ("null" in res.serviceTier) {
      appliedServiceTier = null
    }
  }
  return { threadId, thread: res.thread, appliedServiceTier, raw: res }
}

export async function resumeThread(cred, threadId, { wait = true, sharedAccess = false, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  return callAsbUnary(
    RPC_METHODS.RESUME,
    { threadId, wait, sharedAccess },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function interruptTurn(cred, threadId, turnId, { fetchImpl = fetch, grpcUrl = ASB_GRPC_URL } = {}) {
  if (!threadId || !turnId) return
  try {
    await callAsbUnary(RPC_METHODS.INTERRUPT_TURN, { threadId, turnId }, cred, { fetchImpl, grpcUrl })
  } catch {
    // Best-effort cancellation cleanup.
  }
}

/**
 * Parses an application/x-ndjson ReadableStream from ThreadService/Attach
 * into decoded ASB stream envelope objects.
 */
export async function* iterNdjsonEnvelopes(body, { maxLineBytes = 32 * 1024 * 1024, signal } = {}) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  const onAbort = () => {
    reader.cancel().catch(() => {})
  }
  if (signal) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
      } else if (done) {
        buf += decoder.decode()
      }

      let nl
      while ((nl = buf.indexOf("\n")) !== -1) {
        const rawLine = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (rawLine.length > maxLineBytes) {
          throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        }
        const line = rawLine.trim()
        if (!line) continue
        yield JSON.parse(line)
      }

      if (buf.length > maxLineBytes) {
        throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
      }

      if (done) {
        const tail = buf.trim()
        if (tail) yield JSON.parse(tail)
        return
      }
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort)
    try {
      reader.releaseLock()
    } catch {}
  }
}

/**
 * Manages clean prewarmed standby aeon_child threads + stateful responseId -> threadId chains.
 * Standby threads are unused (0 turns), guaranteeing zero cross-conversation leakage.
 */
export class AeonChildSessionManager {
  constructor({
    maxStandby = 2,
    standbyTtlMs = 4 * 60 * 1000,
    maxChains = 200,
    pendingTtlMs = 10 * 60 * 1000,
    convTtlMs = 15 * 60 * 1000,
    maxConvThreads = 100,
  } = {}) {
    this.maxStandby = maxStandby
    this.standbyTtlMs = standbyTtlMs
    this.maxChains = maxChains
    this.pendingTtlMs = pendingTtlMs
    this.convTtlMs = convTtlMs
    this.maxConvThreads = maxConvThreads
    this.standby = [] // { key, principalKey, threadId, appliedServiceTier, relaxedSandbox, createdAt }
    this.chains = new Map() // responseId -> { threadId, model, principalKey, updatedAt }
    this.replenishing = new Set()
    this.pendingTurns = new Map() // threadId -> PendingTurn
    this.pendingByCallId = new Map() // `${principalKey}\0${clientCallId}` -> PendingTurn
    this.convThreads = new Map() // `${principalKey}\0${prefixHash}` -> { threadId, accountId, principalKey, model, appliedServiceTier, lastUsage, updatedAt, inFlight }
    this.relaxedPrincipals = new Set() // principalKey requiring workspace-default sandbox/approvalPolicy
    this.observedContextWindows = new Map() // lower(modelId) -> live modelContextWindow observed from threadTokenUsageUpdated
    this._epoch = 0
  }

  _key(cred, model, devInstructions = "", serviceTier = "", modelContextWindow = null) {
    const h = crypto
      .createHash("sha256")
      .update(`${credPrincipalKey(cred)}\0${model}\0${serviceTier || ""}\0${modelContextWindow || ""}\0${devInstructions || ""}`)
      .digest("hex")
      .slice(0, 16)
    return h
  }

  _convKey(principalKey, prefixHash) {
    return `${principalKey || ""}\0${prefixHash}`
  }

  _pendingCallKey(principalKey, callId) {
    return `${principalKey || ""}\0${callId}`
  }

  markRelaxedPrincipal(cred) {
    const pk = credPrincipalKey(cred)
    this.relaxedPrincipals.add(pk)
    // Purge any prewarmed permissive-sandbox standby threads for this principal so subsequent turns don't hit 403 again.
    this.standby = this.standby.filter((x) => x.principalKey !== pk || x.relaxedSandbox)
  }

  recordModelContextWindow(model, windowTokens) {
    const m = String(model || "").trim().toLowerCase()
    const n = Number(windowTokens || 0)
    if (!m || !Number.isFinite(n) || n <= 0) return
    this.observedContextWindows.set(m, Math.floor(n))
  }

  getObservedContextWindow(model) {
    const m = String(model || "").trim().toLowerCase()
    if (!m) return 0
    return this.observedContextWindows.get(m) || 0
  }

  clear() {
    this._epoch++
    this.standby = []
    this.chains.clear()
    this.pendingTurns.clear()
    this.pendingByCallId.clear()
    this.convThreads.clear()
    this.relaxedPrincipals.clear()
    this.observedContextWindows.clear()
  }

  _prune() {
    const now = Date.now()
    this.standby = this.standby.filter((x) => now - x.createdAt < this.standbyTtlMs)
    if (this.chains.size > this.maxChains) {
      const oldest = [...this.chains.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, this.chains.size - this.maxChains)) {
        this.chains.delete(k)
      }
    }
    for (const [tid, pending] of this.pendingTurns.entries()) {
      if (!pending.inFlight && now - pending.updatedAt > this.pendingTtlMs) {
        this.clearPendingTurn(tid)
      }
    }
    for (const [hash, entry] of this.convThreads.entries()) {
      if (!entry.inFlight && now - entry.updatedAt > this.convTtlMs) {
        this.convThreads.delete(hash)
      }
    }
    if (this.convThreads.size > this.maxConvThreads) {
      const oldest = [...this.convThreads.entries()]
        .filter(([, v]) => !v.inFlight)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, Math.max(0, this.convThreads.size - this.maxConvThreads))) {
        this.convThreads.delete(k)
      }
    }
  }

  getChain(responseId, cred = null) {
    if (!responseId) return null
    const entry = this.chains.get(String(responseId)) || null
    if (!entry) return null
    if (cred && entry.principalKey && entry.principalKey !== credPrincipalKey(cred)) {
      return null
    }
    return entry
  }

  saveChain(responseId, threadId, model, cred = null, meta = {}) {
    if (!responseId || !threadId) return
    this.chains.set(String(responseId), {
      threadId,
      model,
      principalKey: cred ? credPrincipalKey(cred) : "",
      lastDevHash: meta?.devHash ? String(meta.devHash) : "",
      lastUsage: meta?.usage || null,
      updatedAt: Date.now(),
    })
    this._prune()
  }

  deleteChain(responseId) {
    if (!responseId) return
    this.chains.delete(String(responseId))
  }

  registerPendingToolCalls({ cred, threadId, turnId, model, appliedServiceTier, calls, answeredRequestIds, toolMetaMap, lastUsage }) {
    if (!threadId || !Array.isArray(calls) || calls.length === 0) return null
    const existing = this.pendingTurns.get(threadId)
    const pending = existing || {
      threadId,
      turnId: turnId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      credAccountId: sanitizeUpstreamAccountId(cred?.accountId),
      principalKey: cred ? credPrincipalKey(cred) : "",
      calls: new Map(),
      answeredRequestIds: new Set(),
      toolMetaMap: toolMetaMap || null,
      lastUsage: lastUsage || null,
      inFlight: false,
      updatedAt: Date.now(),
    }
    pending.turnId = turnId || pending.turnId
    pending.model = model || pending.model
    pending.appliedServiceTier = appliedServiceTier ?? pending.appliedServiceTier
    if (cred) pending.principalKey = credPrincipalKey(cred)
    if (toolMetaMap && toolMetaMap.size > 0) pending.toolMetaMap = toolMetaMap
    if (lastUsage && (lastUsage.inputTokens > 0 || lastUsage.outputTokens > 0)) {
      pending.lastUsage = lastUsage
    }
    pending.inFlight = false
    pending.updatedAt = Date.now()
    if (answeredRequestIds) {
      for (const rid of answeredRequestIds) pending.answeredRequestIds.add(rid)
    }
    for (const c of calls) {
      pending.calls.set(c.callId, {
        callId: c.callId,
        requestId: c.requestId,
        name: c.name,
        answered: false,
      })
      this.pendingByCallId.set(this._pendingCallKey(pending.principalKey, c.callId), pending)
    }
    this.pendingTurns.set(threadId, pending)
    this._prune()
    return pending
  }

  matchPendingToolResults(cred, toolResults) {
    this._prune()
    if (!Array.isArray(toolResults) || toolResults.length === 0) return null
    const reqPrincipal = credPrincipalKey(cred)
    for (let i = toolResults.length - 1; i >= 0; i--) {
      const cid = String(toolResults[i]?.callId || "")
      if (!cid) continue
      const pending = this.pendingByCallId.get(this._pendingCallKey(reqPrincipal, cid))
      if (!pending || pending.inFlight) continue
      if (pending.principalKey && pending.principalKey !== reqPrincipal) continue
      const callEntry = pending.calls.get(cid)
      if (callEntry && !callEntry.answered) {
        return pending
      }
    }
    return null
  }

  clearPendingTurn(threadId) {
    const pending = this.pendingTurns.get(threadId)
    if (!pending) return
    for (const cid of pending.calls.keys()) {
      const key = this._pendingCallKey(pending.principalKey, cid)
      if (this.pendingByCallId.get(key) === pending) {
        this.pendingByCallId.delete(key)
      }
    }
    this.pendingTurns.delete(threadId)
  }

  checkoutConversationThread(cred, prefixHash) {
    this._prune()
    if (!prefixHash) return null
    const reqPrincipal = credPrincipalKey(cred)
    const entry = this.convThreads.get(this._convKey(reqPrincipal, prefixHash))
    if (!entry || entry.inFlight) return null
    if (entry.principalKey && entry.principalKey !== reqPrincipal) return null
    entry.inFlight = true
    entry.updatedAt = Date.now()
    return entry
  }

  saveConversationThread(prefixHash, { threadId, accountId, principalKey, cred, model, appliedServiceTier, lastUsage = null }) {
    if (!prefixHash || !threadId) return
    const cleanAcct = sanitizeUpstreamAccountId(accountId)
    const pk = principalKey || (cred ? credPrincipalKey(cred) : cleanAcct ? `a:${cleanAcct}\0` : "")
    this.convThreads.set(this._convKey(pk, prefixHash), {
      threadId,
      accountId: cleanAcct,
      principalKey: pk,
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      lastUsage: lastUsage || null,
      updatedAt: Date.now(),
      inFlight: false,
    })
    this._prune()
  }

  releaseConversationThread(prefixHash, { drop = false, cred = null, principalKey = "", threadId = "" } = {}) {
    if (!prefixHash) return
    const pk = principalKey || (cred ? credPrincipalKey(cred) : "")
    const mapKey = this._convKey(pk, prefixHash)
    const entry = this.convThreads.get(mapKey)
    if (!entry) return
    if (threadId && entry.threadId !== threadId) return
    if (drop) this.convThreads.delete(mapKey)
    else {
      entry.inFlight = false
      entry.updatedAt = Date.now()
    }
  }

  async _prewarmFresh(
    cred,
    { model, serviceTier, modelContextWindow = null, developerInstructions, baseInstructions, dynamicTools, fetchImpl, signal, grpcUrl },
  ) {
    const pk = credPrincipalKey(cred)
    if (this.relaxedPrincipals.has(pk)) {
      const pre = await prewarmAeonChild(cred, {
        model,
        serviceTier,
        modelContextWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        sandbox: null,
        approvalPolicy: null,
        fetchImpl,
        signal,
        grpcUrl,
      })
      return { ...pre, relaxedSandbox: true }
    }
    try {
      const pre = await prewarmAeonChild(cred, {
        model,
        serviceTier,
        modelContextWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        signal,
        grpcUrl,
      })
      return { ...pre, relaxedSandbox: false }
    } catch (err) {
      if (err?.httpStatus === 403 && !signal?.aborted) {
        const pre = await prewarmAeonChild(cred, {
          model,
          serviceTier,
          modelContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
        })
        this.markRelaxedPrincipal(cred)
        return { ...pre, relaxedSandbox: true }
      }
      throw err
    }
  }

  async acquireThread(
    cred,
    {
      model,
      serviceTier,
      modelContextWindow = null,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool = true,
      previousResponseId,
      fetchImpl = fetch,
      signal,
      grpcUrl = ASB_GRPC_URL,
    },
  ) {
    this._prune()
    const tier = normalizeServiceTier(serviceTier, null)
    const ctxWindow = normalizeModelContextWindow(modelContextWindow, null)
    const hasTools = Array.isArray(dynamicTools) && dynamicTools.length > 0
    if (previousResponseId) {
      const existing = this.getChain(previousResponseId, cred)
      if (existing) {
        try {
          await resumeThread(cred, existing.threadId, { wait: true, fetchImpl, signal, grpcUrl })
          return {
            threadId: existing.threadId,
            reused: true,
            chained: true,
            appliedServiceTier: tier,
            relaxedSandbox: false,
            lastDevHash: existing.lastDevHash || "",
            lastUsage: existing.lastUsage || null,
          }
        } catch (err) {
          if (signal?.aborted || err?.httpStatus === 401 || err?.httpStatus === 429) {
            throw err
          }
          if (isThreadAccessOrMissingError(err)) {
            this.deleteChain(previousResponseId)
          } else {
            return {
              threadId: existing.threadId,
              reused: true,
              chained: true,
              appliedServiceTier: tier,
              relaxedSandbox: false,
              lastDevHash: existing.lastDevHash || "",
              lastUsage: existing.lastUsage || null,
            }
          }
        }
      }
    }

    const canStandby = warmPool && !baseInstructions && !hasTools
    const key = this._key(cred, model, developerInstructions, tier || "", ctxWindow)
    if (canStandby) {
      const idx = this.standby.findIndex((x) => x.key === key)
      if (idx >= 0) {
        const picked = this.standby.splice(idx, 1)[0]
        this._replenishAsync(cred, { model, serviceTier: tier, modelContextWindow: ctxWindow, developerInstructions, fetchImpl, grpcUrl })
        return {
          threadId: picked.threadId,
          reused: true,
          chained: false,
          appliedServiceTier: picked.appliedServiceTier ?? tier,
          relaxedSandbox: Boolean(picked.relaxedSandbox),
        }
      }
    }

    const pre = await this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      modelContextWindow: ctxWindow,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
    })

    if (canStandby) {
      this._replenishAsync(cred, { model, serviceTier: tier, modelContextWindow: ctxWindow, developerInstructions, fetchImpl, grpcUrl })
    }

    return {
      threadId: pre.threadId,
      reused: false,
      chained: false,
      appliedServiceTier: pre.appliedServiceTier,
      relaxedSandbox: pre.relaxedSandbox,
    }
  }

  _replenishAsync(cred, { model, serviceTier, modelContextWindow = null, developerInstructions, fetchImpl, grpcUrl }) {
    const tier = normalizeServiceTier(serviceTier, null)
    const ctxWindow = normalizeModelContextWindow(modelContextWindow, null)
    const key = this._key(cred, model, developerInstructions, tier || "", ctxWindow)
    const principalKey = credPrincipalKey(cred)
    if (this.replenishing.has(key)) return
    if (this.standby.filter((x) => x.key === key).length >= 1) return
    if (this.standby.length >= this.maxStandby) return

    const epoch = this._epoch
    this.replenishing.add(key)
    this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      modelContextWindow: ctxWindow,
      developerInstructions,
      fetchImpl,
      grpcUrl,
    })
      .then((res) => {
        if (epoch !== this._epoch) return
        if (this.relaxedPrincipals.has(principalKey) && !res.relaxedSandbox) return
        this._prune()
        if (this.standby.length < this.maxStandby) {
          this.standby.push({
            key,
            principalKey,
            threadId: res.threadId,
            appliedServiceTier: res.appliedServiceTier,
            relaxedSandbox: res.relaxedSandbox,
            createdAt: Date.now(),
          })
        }
      })
      .catch(() => {})
      .finally(() => {
        this.replenishing.delete(key)
      })
  }
}

export const defaultSessionManager = new AeonChildSessionManager()

/**
 * Full end-to-end streaming execution on an aeon_child thread:
 *   - Tool-call continuation path: Attach -> ThreadService/RespondServerRequest (resumes parked turn)
 *   - Standard turn path: Prewarm/Resume -> ThreadService/Attach (application/x-ndjson) -> ThreadService/AddUserMessage
 * Yields normalized events (deltas, native dynamic tool calls, usage, turn_completed).
 */
export async function* executeAeonChildStream(
  cred,
  {
    model = "gpt-6.2-sol",
    effort = "medium",
    serviceTier,
    modelContextWindow = null,
    inputItems,
    latestInputItems,
    chainedInputItems,
    developerInstructions,
    developerInstructionsHash,
    baseInstructions,
    dynamicTools,
    toolMetaMap,
    toolResults,
    conversationPrefixHash,
    outputSchema,
    reasoningSummary = true,
    warmPool = true,
    previousResponseId,
    threadId: explicitThreadId,
    canReplayFullHistory = true,
    estimatedPromptTokens = 0,
    estimatedDeltaTokens = 0,
    toolCallSettleMs = 250,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
    onDebugEvent,
  },
) {
  if ((!Array.isArray(inputItems) || inputItems.length === 0) && (!Array.isArray(toolResults) || toolResults.length === 0)) {
    throw new Error("AddUserMessage requires at least one input item")
  }

  const startedAt = Date.now()
  const requestedServiceTier = normalizeServiceTier(serviceTier, null)
  const requestedContextWindow = normalizeModelContextWindow(modelContextWindow, null)

  async function openAttach(tid, ctl) {
    const attachRes = await fetchImpl(grpcUrl, {
      method: "POST",
      headers: buildAsbHeaders(cred, "application/x-ndjson"),
      body: JSON.stringify({
        method: RPC_METHODS.ATTACH,
        request: { threadId: tid },
      }),
      signal: ctl.signal,
      redirect: "error",
    })

    if (!attachRes.ok) {
      const errText = await attachRes.text().catch(() => "")
      const retryAfter = attachRes.headers?.get?.("retry-after") || ""
      let parsedErr = null
      try {
        parsedErr = errText ? JSON.parse(errText) : null
      } catch {
        parsedErr = null
      }
      const errMsg = parsedErr?.message || parsedErr?.detail || parsedErr?.error?.message || errText.slice(0, 300) || `HTTP ${attachRes.status}`
      const codexErrorInfo = extractCodexErrorInfo(parsedErr?.error || parsedErr)
      throw new AsbRpcError(`ASB ThreadService/Attach failed (HTTP ${attachRes.status}): ${errMsg}`, {
        code: parsedErr?.code,
        httpStatus: attachRes.status,
        body: parsedErr ?? errText,
        signIn: attachRes.status === 401 ? "expired" : undefined,
        codexErrorInfo,
        retryAfter,
      })
    }

    const ct = (attachRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()
    if (ct !== "application/x-ndjson" || !attachRes.body) {
      throw new AsbRpcError(`ASB ThreadService/Attach expected application/x-ndjson, got ${ct || "empty"}`, {
        httpStatus: attachRes.status,
      })
    }
    return attachRes
  }

  // Shared NDJSON envelope pump supporting both notifications and native dynamicToolCall serverRequests.
  async function* pumpAttachStream({
    attachRes,
    attachCtl,
    threadId,
    turnIdRef,
    appliedServiceTier,
    answeredRequestIds,
    activeToolMetaMap,
    allowReconnectOnEmptyEof = true,
    priorUsage = null,
    isResumedToolTurn = false,
  }) {
    let latestUsage = null
    let reroutedModel = null
    let completed = false
    let parkedForTools = false
    let emittedFinalOutput = false
    let emittedReasoning = false
    let sawStepProgress = false
    let emittedOutputChars = 0
    const collectedToolCalls = []
    const seenNewReqIds = new Set()
    let settleTimer = null

    const clearSettle = () => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const schedulePark = () => {
      clearSettle()
      parkedForTools = true
      const delay = Math.max(0, Number(toolCallSettleMs) || 0)
      if (delay === 0) {
        attachCtl.abort()
      } else {
        settleTimer = setTimeout(() => {
          settleTimer = null
          attachCtl.abort()
        }, delay)
      }
    }

    let currentAttachRes = attachRes
    let reattachedOnce = false
    try {
      while (true) {
        for await (const env of iterNdjsonEnvelopes(currentAttachRes.body, { signal: attachCtl.signal })) {
          if (onDebugEvent) {
            try {
              onDebugEvent(env)
            } catch {}
          }

          if (env && typeof env === "object" && env.error) {
            const msg = env.error?.message || "ASB stream error"
            const codexErrorInfo = extractCodexErrorInfo(env.error)
            const mappedStatus = env.error?.code ? mapGrpcCodeToHttpStatus(env.error.code) : undefined
            throw new AsbRpcError(msg, { code: env.error?.code, httpStatus: mappedStatus, body: env.error, codexErrorInfo })
          }

          // Native ServerRequest handling (dynamicTools -> itemToolCall)
          const sr = env?.result?.serverRequest
          if (sr && typeof sr === "object") {
            if (sr.itemToolCall) {
              const tc = sr.itemToolCall
              const reqId = extractServerRequestId(tc.id)
              if (reqId && (answeredRequestIds.has(reqId) || seenNewReqIds.has(reqId))) {
                continue
              }
              const p = tc.params || {}
              if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
              if (reqId) seenNewReqIds.add(reqId)
              if (p.turnId && !turnIdRef.value) turnIdRef.value = p.turnId
              const callId = sanitizeToolCallId(p.callId || reqId)
              const name = String(p.tool || "")
              const rawArgs = p.arguments
              let argumentsObj = {}
              let argumentsJson = "{}"
              if (typeof rawArgs === "string") {
                argumentsJson = rawArgs
                try {
                  const parsed = JSON.parse(rawArgs)
                  argumentsObj = parsed && typeof parsed === "object" ? parsed : {}
                } catch {
                  argumentsObj = {}
                }
              } else if (rawArgs && typeof rawArgs === "object") {
                argumentsObj = rawArgs
                argumentsJson = JSON.stringify(rawArgs)
              }
              const toolCallEv = {
                type: "tool_call",
                index: collectedToolCalls.length,
                callId,
                requestId: reqId,
                name,
                namespace: p.namespace || "",
                argumentsObj,
                argumentsJson,
                toolMetaMap: activeToolMetaMap || null,
                threadId,
                turnId: p.turnId || turnIdRef.value || "",
              }
              emittedFinalOutput = true
              sawStepProgress = true
              emittedOutputChars += name.length + argumentsJson.length + 16
              collectedToolCalls.push(toolCallEv)
              yield toolCallEv
              schedulePark()
              continue
            }

            // Reject unexpected non-dynamic-tool approval requests so the cloud turn never hangs.
            const otherKey = Object.keys(sr)[0]
            const otherReqId = extractServerRequestId(sr[otherKey]?.id)
            if (otherReqId && !answeredRequestIds.has(otherReqId)) {
              answeredRequestIds.add(otherReqId)
              rejectServerRequest(cred, {
                threadId,
                requestId: otherReqId,
                message: "Use the provided client dynamic tools instead of built-in cloud sandbox tools.",
                fetchImpl,
                grpcUrl,
              }).catch(() => {})
            }
            continue
          }

          const notif = env?.result?.notification
          if (!notif || typeof notif !== "object") continue

          if (notif.error?.params) {
            const ep = notif.error.params
            if (turnIdRef.value && ep.turnId && ep.turnId !== turnIdRef.value) continue
            const rawErrMsg = ep.error?.message || ep.message || "Cloud turn error"
            const embedded = parseEmbeddedUpstreamError(rawErrMsg)
            const msg = embedded?.message || rawErrMsg
            const codexErrorInfo = extractCodexErrorInfo(ep.error || ep)
            const contextWindowExceeded = isContextWindowExceededError(
              { message: msg, httpStatus: embedded?.httpStatus, body: ep, codexErrorInfo },
              codexErrorInfo,
            )
            yield {
              type: "error",
              message: msg,
              errorInfo: codexErrorInfo || null,
              errorHttpStatus: embedded?.httpStatus,
              errorType: embedded?.type || null,
              errorCode: embedded?.code || null,
              errorParam: embedded?.param || null,
              contextWindowExceeded,
              raw: ep,
            }
            if (!ep.willRetry) {
              throw new AsbRpcError(msg, {
                httpStatus: embedded?.httpStatus,
                errorType: embedded?.type,
                errorCode: embedded?.code,
                param: embedded?.param,
                body: ep,
                codexErrorInfo,
                contextWindowExceeded,
              })
            }
            continue
          }

          if (notif.turnStarted?.params) {
            const p = notif.turnStarted.params
            const tid = p.turn?.id || turnIdRef.value
            if (!turnIdRef.value && tid) turnIdRef.value = tid
            if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
            yield { type: "turn_started", threadId, turnId: turnIdRef.value, turn: p.turn }
            continue
          }

          if (notif.modelRerouted?.params) {
            const p = notif.modelRerouted.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            reroutedModel = p.toModel || reroutedModel
            yield {
              type: "model_rerouted",
              fromModel: p.fromModel || model,
              toModel: p.toModel || "",
              reason: p.reason || "",
            }
            continue
          }

          if (notif.itemReasoningSummaryPartAdded?.params) {
            const p = notif.itemReasoningSummaryPartAdded.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            yield {
              type: "reasoning_summary_part_added",
              itemId: p.itemId || "",
              summaryIndex: Number(p.summaryIndex || 0),
            }
            continue
          }

          if (notif.itemReasoningSummaryTextDelta?.params) {
            const p = notif.itemReasoningSummaryTextDelta.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            if (typeof p.delta === "string" && p.delta.length > 0) {
              emittedReasoning = true
              sawStepProgress = true
              emittedOutputChars += p.delta.length
              yield {
                type: "reasoning_summary_delta",
                delta: p.delta,
                itemId: p.itemId || "",
                summaryIndex: Number(p.summaryIndex || 0),
              }
            }
            continue
          }

          if (notif.itemReasoningTextDelta?.params) {
            const p = notif.itemReasoningTextDelta.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            if (typeof p.delta === "string" && p.delta.length > 0) {
              emittedReasoning = true
              sawStepProgress = true
              emittedOutputChars += p.delta.length
              yield {
                type: "reasoning_delta",
                delta: p.delta,
                itemId: p.itemId || "",
                contentIndex: Number(p.contentIndex || 0),
              }
            }
            continue
          }

          if (notif.itemAgentMessageDelta?.params) {
            const p = notif.itemAgentMessageDelta.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            if (typeof p.delta === "string" && p.delta.length > 0) {
              emittedFinalOutput = true
              sawStepProgress = true
              emittedOutputChars += p.delta.length
              yield {
                type: "text_delta",
                delta: p.delta,
                itemId: p.itemId || "",
              }
            }
            continue
          }

          if (notif.itemStarted?.params) {
            const p = notif.itemStarted.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            if (p.item?.imageGeneration) {
              const ig = p.item.imageGeneration
              sawStepProgress = true
              yield {
                type: "image_generation_started",
                itemId: ig.id || "",
                status: ig.status || "in_progress",
              }
            }
            continue
          }

          if (notif.itemCompleted?.params) {
            const p = notif.itemCompleted.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            if (p.item?.agentMessage) {
              if (p.item.agentMessage.text) {
                emittedFinalOutput = true
                sawStepProgress = true
              }
              yield {
                type: "agent_message_completed",
                itemId: p.item.agentMessage.id || "",
                text: p.item.agentMessage.text || "",
                phase: p.item.agentMessage.phase || null,
              }
            } else if (p.item?.imageGeneration) {
              const ig = p.item.imageGeneration
              const result = typeof ig.result === "string" ? ig.result : ""
              const revisedPrompt = String(ig.revisedPrompt || ig.revised_prompt || "")
              if (result) emittedFinalOutput = true
              sawStepProgress = true
              yield {
                type: "image_generation_completed",
                itemId: ig.id || "",
                status: ig.status || (result ? "completed" : "failed"),
                result,
                revisedPrompt,
                failure: ig.failure || null,
              }
            }
            continue
          }

          if (notif.threadTokenUsageUpdated?.params) {
            const p = notif.threadTokenUsageUpdated.params
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
            const mcw = Number(p.tokenUsage?.modelContextWindow || 0)
            if (mcw > 0) {
              sessionManager.recordModelContextWindow(reroutedModel || model, mcw)
            }
            const last = p.tokenUsage?.last
            if (last) {
              const candidate = {
                inputTokens: Number(last.inputTokens || 0),
                cachedInputTokens: Number(last.cachedInputTokens || 0),
                cacheWriteInputTokens: Number(last.cacheWriteInputTokens || 0),
                outputTokens: Number(last.outputTokens || 0),
                reasoningOutputTokens: Number(last.reasoningOutputTokens || 0),
                totalTokens:
                  Number(last.totalTokens || 0) ||
                  Number(last.inputTokens || 0) + Number(last.outputTokens || 0),
              }
              // On Path 1 Attach, ASB replays the previous step's identical threadTokenUsageUpdated
              // snapshot before new step output starts; skip the stale duplicate so clients don't get 1-step-lagged usage.
              const isStaleReplay =
                isResumedToolTurn &&
                !sawStepProgress &&
                priorUsage &&
                !priorUsage.estimated &&
                candidate.inputTokens === priorUsage.inputTokens &&
                candidate.outputTokens === priorUsage.outputTokens &&
                candidate.cachedInputTokens === priorUsage.cachedInputTokens &&
                candidate.reasoningOutputTokens === priorUsage.reasoningOutputTokens
              if (!isStaleReplay) {
                latestUsage = candidate
                yield { type: "token_usage", usage: latestUsage }
              }
            }
            continue
          }

          if (notif.turnCompleted?.params) {
            const p = notif.turnCompleted.params
            const tid = p.turn?.id
            if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
            completed = true
            sawStepProgress = true
            clearSettle()
            const turnErrorInfo = extractCodexErrorInfo(p.turn?.error)
            const rawTurnError =
              p.turn?.error?.message ||
              (p.turn?.status === "TURN_STATUS_FAILED" ? (turnErrorInfo || "Cloud turn failed") : null)
            const embeddedTurnError = rawTurnError ? parseEmbeddedUpstreamError(rawTurnError) : null
            const turnError = embeddedTurnError?.message || rawTurnError
            const contextWindowExceeded = Boolean(
              (turnError || turnErrorInfo || p.turn?.error) &&
                isContextWindowExceededError(
                  { message: turnError || "", httpStatus: embeddedTurnError?.httpStatus, body: p.turn?.error, codexErrorInfo: turnErrorInfo },
                  turnErrorInfo,
                ),
            )
            yield {
              type: "turn_completed",
              threadId,
              turnId: tid || turnIdRef.value,
              status: p.turn?.status || "TURN_STATUS_COMPLETED",
              stopReason: collectedToolCalls.length > 0 ? "tool_calls" : "stop",
              toolCalls: collectedToolCalls,
              durationMs: Number(p.turn?.durationMs || Date.now() - startedAt),
              error: turnError,
              errorInfo: turnErrorInfo || null,
              errorHttpStatus: embeddedTurnError?.httpStatus,
              errorType: embeddedTurnError?.type || null,
              errorCode: embeddedTurnError?.code || null,
              errorParam: embeddedTurnError?.param || null,
              contextWindowExceeded,
              usage: latestUsage,
              effectiveModel: reroutedModel || model,
              serviceTier: appliedServiceTier,
            }
            break
          }
        }

        // If the NDJSON stream ended prematurely before any output or turnCompleted (e.g. upstream idle timeout during reasoning),
        // re-attach once to the durable cloud thread before failing.
        if (
          !completed &&
          !parkedForTools &&
          !emittedFinalOutput &&
          !emittedReasoning &&
          !attachCtl.signal.aborted &&
          allowReconnectOnEmptyEof &&
          !reattachedOnce
        ) {
          reattachedOnce = true
          currentAttachRes = await openAttach(threadId, attachCtl)
          continue
        }
        break
      }
    } catch (err) {
      // Only suppress the expected AbortError from our own tool-call settle timer, never real AsbRpcErrors or caller aborts.
      if (!(parkedForTools && attachCtl.signal.aborted && !signal?.aborted && !(err instanceof AsbRpcError))) {
        throw err
      }
    } finally {
      clearSettle()
    }

    if (parkedForTools && collectedToolCalls.length > 0 && !completed) {
      // Upstream ASB does not emit threadTokenUsageUpdated synchronously with itemToolCall.
      // When schedulePark() cuts off the stream before usage arrives, synthesize a conservative
      // non-zero estimate so client auto-compaction trackers never drop to 0.
      if (!latestUsage || (latestUsage.inputTokens === 0 && latestUsage.outputTokens === 0)) {
        const estOut = Math.max(1, Math.ceil(emittedOutputChars / 4))
        const priorIn = Number(priorUsage?.inputTokens || 0)
        const priorOut = Number(priorUsage?.outputTokens || 0)
        const deltaEst = Math.max(0, Number(estimatedDeltaTokens || 0))
        const promptEst = Math.max(0, Number(estimatedPromptTokens || 0))
        const estIn = priorIn > 0 ? Math.max(priorIn + priorOut + deltaEst, promptEst) : promptEst
        if (estIn > 0 || estOut > 0) {
          latestUsage = {
            inputTokens: estIn,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: estOut,
            reasoningOutputTokens: 0,
            totalTokens: estIn + estOut,
            estimated: true,
          }
          yield { type: "token_usage", usage: latestUsage }
        }
      }
      sessionManager.registerPendingToolCalls({
        cred,
        threadId,
        turnId: turnIdRef.value,
        model: reroutedModel || model,
        appliedServiceTier,
        calls: collectedToolCalls,
        answeredRequestIds,
        toolMetaMap: activeToolMetaMap,
        lastUsage: latestUsage,
      })
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_IN_PROGRESS",
        stopReason: "tool_calls",
        toolCalls: collectedToolCalls,
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
      return { parkedForTools: true, completed: false, usage: latestUsage }
    }

    if (!completed && attachCtl.signal.aborted) {
      const abortErr = new Error("ASB ThreadService/Attach stream aborted")
      abortErr.name = "AbortError"
      throw abortErr
    }

    if (!completed && !attachCtl.signal.aborted) {
      if (!emittedFinalOutput) {
        throw new AsbRpcError("ASB ThreadService/Attach stream closed before turn completion", {
          httpStatus: 502,
        })
      }
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_COMPLETED",
        stopReason: "stop",
        toolCalls: [],
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
    }
    return { parkedForTools: false, completed: true }
  }

  // --- Path 1: Resume parked cloud turn by delivering client tool results via RespondServerRequest ---
  let fallbackFromPath1 = false
  const matchedPending = sessionManager.matchPendingToolResults(cred, toolResults)
  if (matchedPending) {
    matchedPending.inFlight = true
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    let resumed = false
    let parkedAgain = false
    let pendingSettled = false
    let emittedOutput = false
    let overflowFallback = false
    const canFallbackFull = canReplayFullHistory !== false && Array.isArray(inputItems) && inputItems.length > 0
    const threadId = matchedPending.threadId
    const turnIdRef = { value: matchedPending.turnId || null }
    try {
      const attachRes = await openAttach(threadId, attachCtl)
      const byCallId = new Map(toolResults.map((r) => [String(r.callId), r]))
      const toAnswer = [...matchedPending.calls.values()].filter((c) => !c.answered)
      for (const entry of toAnswer) {
        const resItem = byCallId.get(entry.callId)
        entry.answered = true
        matchedPending.answeredRequestIds.add(entry.requestId)
        await respondDynamicToolCall(cred, {
          threadId,
          requestId: entry.requestId,
          content: resItem ? resItem.content : "Tool call was not executed by the client.",
          success: resItem ? !resItem.isError : false,
          fetchImpl,
          signal: attachCtl.signal,
          grpcUrl,
        })
      }
      resumed = true

      yield {
        type: "thread_ready",
        threadId,
        reused: true,
        resumedToolTurn: true,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: matchedPending.appliedServiceTier,
      }
      yield { type: "attached", threadId }

      const effectiveToolMetaMap = (toolMetaMap && toolMetaMap.size > 0) ? toolMetaMap : matchedPending.toolMetaMap
      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId,
        turnIdRef,
        appliedServiceTier: matchedPending.appliedServiceTier,
        answeredRequestIds: matchedPending.answeredRequestIds,
        activeToolMetaMap: effectiveToolMetaMap,
        priorUsage: matchedPending.lastUsage || null,
        isResumedToolTurn: true,
      })
      let pumpDone = false
      try {
        while (true) {
          const step = await pump.next()
          if (step.done) {
            pumpDone = true
            parkedAgain = Boolean(step.value?.parkedForTools)
            break
          }
          const ev = step.value
          if (
            ev.type === "text_delta" ||
            ev.type === "reasoning_delta" ||
            ev.type === "reasoning_summary_delta" ||
            ev.type === "tool_call" ||
            ev.type === "image_generation_started" ||
            ev.type === "image_generation_completed" ||
            (ev.type === "agent_message_completed" && Boolean(ev.text))
          ) {
            emittedOutput = true
          }
          if (ev.type === "error" && ev.contextWindowExceeded && canFallbackFull && !emittedOutput && !signal?.aborted) {
            continue
          }
          if (ev.type === "turn_completed" && ev.contextWindowExceeded && canFallbackFull && !emittedOutput && !signal?.aborted) {
            overflowFallback = true
            break
          }
          yield ev
        }
      } finally {
        if (!pumpDone) await pump.return?.().catch?.(() => {})
      }

      pendingSettled = true
      if (overflowFallback) {
        sessionManager.clearPendingTurn(threadId)
        fallbackFromPath1 = true
      } else {
        if (!parkedAgain) {
          sessionManager.clearPendingTurn(threadId)
        }
        return
      }
    } catch (err) {
      pendingSettled = true
      sessionManager.clearPendingTurn(threadId)
      const status = Number(err?.httpStatus || 0)
      const canRecoverOverflow =
        canFallbackFull && !emittedOutput && isContextWindowExceededError(err) && !signal?.aborted
      if (canRecoverOverflow) {
        fallbackFromPath1 = true
      } else if (
        resumed ||
        signal?.aborted ||
        status === 401 ||
        status === 429 ||
        !canFallbackFull
      ) {
        throw err
      }
    } finally {
      if (!pendingSettled && !parkedAgain) {
        sessionManager.clearPendingTurn(threadId)
      }
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedAgain && threadId && turnIdRef.value) {
        interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
    }
  }

  // --- Path 2: Standard turn (reuse matched multi-turn thread if safe, else Prewarm -> Attach -> AddUserMessage) ---
  let appliedServiceTier = requestedServiceTier
  let threadId = fallbackFromPath1 ? null : explicitThreadId
  let reused = false
  let checkedOutConvHash = null
  let checkedOutConvUsage = null
  let effectiveInputItems = inputItems

  if (!fallbackFromPath1 && !threadId && !previousResponseId && conversationPrefixHash && Array.isArray(latestInputItems) && latestInputItems.length > 0) {
    const conv = sessionManager.checkoutConversationThread(cred, conversationPrefixHash)
    if (conv) {
      checkedOutConvHash = conversationPrefixHash
      checkedOutConvUsage = conv.lastUsage || null
      threadId = conv.threadId
      reused = true
      appliedServiceTier = conv.appliedServiceTier
      effectiveInputItems = latestInputItems
    }
  }

  const runTurnOnThread = async function* ({
    tid,
    isReused,
    tierApplied,
    itemsToSend,
    allowFallbackOnPreAdmitError,
    allowFallbackOnContextOverflow = false,
    sendDeveloperInstructions = false,
    priorUsage = null,
  }) {
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    const turnIdRef = { value: null }
    let parkedForTools = false
    let admitted = false
    let emittedOutput = false
    try {
      const attachRes = await openAttach(tid, attachCtl)
      const clientUserMessageId = crypto.randomUUID()
      const addReq = {
        threadId: tid,
        clientUserMessageId,
        model,
        effort: clampEffortForModel(model, effort),
        input: { values: itemsToSend },
      }
      if (requestedServiceTier) {
        addReq.serviceTier = { string: requestedServiceTier }
      }
      if (reasoningSummary) {
        addReq.summary = { string: "REASONING_SUMMARY_STRING_AUTO" }
      }
      if (sendDeveloperInstructions && developerInstructions) {
        addReq.developerInstructions = String(developerInstructions)
      }
      if (outputSchema && typeof outputSchema === "object") {
        addReq.outputSchema = outputSchema
      }

      const addRes = await callAsbUnary(RPC_METHODS.ADD_USER_MESSAGE, addReq, cred, {
        fetchImpl,
        signal: attachCtl.signal,
        grpcUrl,
      })
      admitted = true
      turnIdRef.value = addRes?.turn?.id || null

      yield {
        type: "thread_ready",
        threadId: tid,
        reused: isReused,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: tierApplied,
      }
      yield { type: "attached", threadId: tid }
      yield {
        type: "admitted",
        threadId: tid,
        turnId: turnIdRef.value,
        admissionOutcome: addRes?.admissionOutcome || "",
        ownerCluster: addRes?.ownerCluster || "",
        clientUserMessageId,
      }

      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId: tid,
        turnIdRef,
        appliedServiceTier: tierApplied,
        answeredRequestIds: new Set(),
        activeToolMetaMap: toolMetaMap,
        priorUsage,
        isResumedToolTurn: false,
      })
      let pumpDone = false
      try {
        while (true) {
          const step = await pump.next()
          if (step.done) {
            pumpDone = true
            parkedForTools = Boolean(step.value?.parkedForTools)
            break
          }
          const ev = step.value
          if (
            ev.type === "text_delta" ||
            ev.type === "reasoning_delta" ||
            ev.type === "reasoning_summary_delta" ||
            ev.type === "tool_call" ||
            ev.type === "image_generation_started" ||
            ev.type === "image_generation_completed" ||
            (ev.type === "agent_message_completed" && Boolean(ev.text))
          ) {
            emittedOutput = true
          }
          if (ev.type === "error" && ev.contextWindowExceeded && allowFallbackOnContextOverflow && !emittedOutput && !signal?.aborted) {
            // Defer yielding non-terminal error while we retry on a fresh Prewarm thread.
            continue
          }
          if (ev.type === "turn_completed" && ev.contextWindowExceeded && allowFallbackOnContextOverflow && !emittedOutput && !signal?.aborted) {
            return {
              admitted,
              parkedForTools: false,
              fallbackNeeded: true,
              contextOverflow: true,
              error: new AsbRpcError(ev.error || "Context window exceeded", {
                codexErrorInfo: ev.errorInfo,
                contextWindowExceeded: true,
              }),
            }
          }
          yield ev
        }
      } finally {
        if (!pumpDone) await pump.return?.().catch?.(() => {})
      }
      return { admitted, parkedForTools }
    } catch (err) {
      const status = Number(err?.httpStatus || 0)
      if (allowFallbackOnPreAdmitError && !admitted && !signal?.aborted && status !== 400 && status !== 401 && status !== 429) {
        return { admitted: false, parkedForTools: false, fallbackNeeded: true, error: err }
      }
      if (allowFallbackOnContextOverflow && !emittedOutput && isContextWindowExceededError(err) && !signal?.aborted) {
        return { admitted, parkedForTools: false, fallbackNeeded: true, contextOverflow: true, error: err }
      }
      throw err
    } finally {
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedForTools && tid && turnIdRef.value) {
        interruptTurn(cred, tid, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
    }
  }

  if (checkedOutConvHash && threadId) {
    const convThreadId = threadId
    let convReleased = false
    let gen = null
    let genDone = false
    try {
      await resumeThread(cred, convThreadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
      if (signal?.aborted) {
        const abortErr = new Error("Aborted during ThreadService/Resume")
        abortErr.name = "AbortError"
        throw abortErr
      }
      gen = runTurnOnThread({
        tid: convThreadId,
        isReused: true,
        tierApplied: appliedServiceTier,
        itemsToSend: effectiveInputItems,
        allowFallbackOnPreAdmitError: true,
        allowFallbackOnContextOverflow: true,
        sendDeveloperInstructions: false,
        priorUsage: checkedOutConvUsage,
      })
      let outcome = null
      while (true) {
        const step = await gen.next()
        if (step.done) {
          genDone = true
          outcome = step.value
          break
        }
        yield step.value
      }
      if (!outcome?.fallbackNeeded) {
        convReleased = true
        sessionManager.releaseConversationThread(checkedOutConvHash, {
          drop: Boolean(outcome?.parkedForTools || signal?.aborted),
          cred,
          threadId: convThreadId,
        })
        return
      }
      // Cached thread expired, rejected, or hit cloud context overflow: drop it and fall back cleanly to fresh Prewarm.
      convReleased = true
      sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true, cred, threadId: convThreadId })
      threadId = null
      reused = false
      effectiveInputItems = inputItems
    } finally {
      if (gen && !genDone) await gen.return?.().catch?.(() => {})
      if (!convReleased) {
        sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true, cred, threadId: convThreadId })
      }
    }
  }

  let acquiredFromCache = false
  let chainedFromPrev = false
  let chainedLastDevHash = ""
  let chainedLastUsage = null
  let relaxedSandbox = false
  if (!threadId) {
    const acquired = await sessionManager.acquireThread(cred, {
      model,
      serviceTier: requestedServiceTier,
      modelContextWindow: requestedContextWindow,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool,
      previousResponseId: fallbackFromPath1 ? "" : previousResponseId,
      fetchImpl,
      signal,
      grpcUrl,
    })
    threadId = acquired.threadId
    reused = acquired.reused
    acquiredFromCache = Boolean(acquired.reused)
    chainedFromPrev = Boolean(acquired.chained)
    chainedLastDevHash = acquired.lastDevHash || ""
    chainedLastUsage = acquired.lastUsage || null
    relaxedSandbox = Boolean(acquired.relaxedSandbox)
    if ("appliedServiceTier" in acquired) {
      appliedServiceTier = acquired.appliedServiceTier
    }
  } else {
    await resumeThread(cred, threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
    reused = true
  }

  // Allow pre-admission fallback when reusing standby/chained threads (e.g. expired or 403/404)
  // or when a fresh thread with permissive sandbox hits HTTP 403 on workspace policy.
  const canRetryFresh = acquiredFromCache || (!reused && !relaxedSandbox)
  const currentDevHash =
    developerInstructionsHash ||
    (developerInstructions
      ? crypto.createHash("sha256").update(String(developerInstructions)).digest("hex").slice(0, 20)
      : "")
  // Prewarm / standby / convThreads already carry developerInstructions; only pass on AddUserMessage for
  // explicitly resumed threads or chained threads whose developerInstructions are unrecorded or changed.
  const sendDevOnAdd =
    Boolean(explicitThreadId) ||
    (chainedFromPrev && Boolean(developerInstructions) && (!chainedLastDevHash || chainedLastDevHash !== currentDevHash))
  const itemsForPrimary =
    chainedFromPrev && Array.isArray(chainedInputItems) && chainedInputItems.length > 0
      ? chainedInputItems
      : effectiveInputItems
  const gen = runTurnOnThread({
    tid: threadId,
    isReused: reused,
    tierApplied: appliedServiceTier,
    itemsToSend: itemsForPrimary,
    allowFallbackOnPreAdmitError: canRetryFresh,
    allowFallbackOnContextOverflow: false,
    sendDeveloperInstructions: sendDevOnAdd,
    priorUsage: chainedLastUsage,
  })
  let outcome = null
  let genDone = false
  try {
    while (true) {
      const step = await gen.next()
      if (step.done) {
        genDone = true
        outcome = step.value
        break
      }
      const ev = step.value
      if (ev.type === "turn_completed" && ev.contextWindowExceeded && chainedFromPrev && previousResponseId) {
        sessionManager.deleteChain(previousResponseId)
      }
      yield ev
    }
  } catch (err) {
    if (isContextWindowExceededError(err) && chainedFromPrev && previousResponseId) {
      sessionManager.deleteChain(previousResponseId)
    }
    throw err
  } finally {
    if (!genDone) await gen.return?.().catch?.(() => {})
  }

  if (!outcome?.fallbackNeeded) return

  const firstErr = outcome.error
  // Fresh thread non-403 failure should propagate immediately without an extra Prewarm.
  if (!acquiredFromCache && firstErr?.httpStatus !== 403) {
    throw firstErr
  }

  if (chainedFromPrev && previousResponseId) {
    sessionManager.deleteChain(previousResponseId)
  }

  // Retry once on a brand-new Prewarm. Whenever HTTP 403 occurred (whether on fresh or standby thread),
  // omit sandbox/approvalPolicy overrides so workspace-managed defaults apply.
  const retryRelaxed = firstErr?.httpStatus === 403
  let retryPre
  try {
    retryPre = retryRelaxed
      ? await prewarmAeonChild(cred, {
          model,
          serviceTier: requestedServiceTier,
          modelContextWindow: requestedContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
        })
      : await sessionManager._prewarmFresh(cred, {
          model,
          serviceTier: requestedServiceTier,
          modelContextWindow: requestedContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          signal,
          grpcUrl,
        })
  } catch (preErr) {
    throw firstErr || preErr
  }

  const retryGen = runTurnOnThread({
    tid: retryPre.threadId,
    isReused: false,
    tierApplied: retryPre.appliedServiceTier,
    itemsToSend: inputItems,
    allowFallbackOnPreAdmitError: false,
    allowFallbackOnContextOverflow: false,
    sendDeveloperInstructions: false,
  })
  let retryDone = false
  let retryAdmitted = false
  try {
    while (true) {
      const step = await retryGen.next()
      if (step.done) {
        retryDone = true
        break
      }
      if (step.value?.type === "admitted") {
        retryAdmitted = true
        if (retryRelaxed) {
          sessionManager.markRelaxedPrincipal(cred)
        }
      }
      yield step.value
    }
  } catch (retryErr) {
    if (retryErr instanceof AsbRpcError && retryErr.httpStatus === 403) {
      const meta = extractTokenMeta(cred?.accessToken, cred?.idToken, cred?.accountId)
      const diagAcct = meta.accountId || sanitizeUpstreamAccountId(cred?.accountId) || "none"
      const diagPlan = cred?.plan || meta.plan || "unknown"
      throw new AsbRpcError(
        `${retryErr.message} [accountId=${diagAcct}, plan=${diagPlan}]`,
        {
          code: retryErr.code,
          httpStatus: retryErr.httpStatus,
          body: retryErr.body,
          signIn: retryErr.signIn,
        },
      )
    }
    throw retryErr
  } finally {
    if (!retryDone) await retryGen.return?.().catch?.(() => {})
    if (retryRelaxed && retryAdmitted) {
      sessionManager.markRelaxedPrincipal(cred)
    }
  }
}

const DIRECT_IMAGE_BACKGROUNDS = new Set(["transparent", "opaque", "auto"])
const DIRECT_IMAGE_QUALITIES = new Set(["low", "medium", "high", "auto"])
const DIRECT_IMAGE_FORMATS = new Set(["png", "jpeg", "webp"])

/**
 * Calls Codex's native direct image endpoints:
 * - POST https://chatgpt.com/backend-api/codex/images/generations
 * - POST https://chatgpt.com/backend-api/codex/images/edits (JSON { prompt, images: [{ image_url }] })
 *
 * Verified live on 2026-12-09 (returns model: "gpt-image-2-codex", independent 24h quota pool
 * x-codex-active-limit: "imagegen_premium"). Sets err.allowDotFallback = true on transport/CF/5xx/404
 * failures so callers can seamlessly fall back to DotCloud aeon_child, while propagating real
 * 400/401/429 errors immediately.
 */
export async function callDirectCodexImages(
  cred,
  reqData,
  {
    fetchImpl = fetch,
    signal,
    generationsUrl = CHATGPT_CODEX_IMAGES_GEN_URL,
    editsUrl = CHATGPT_CODEX_IMAGES_EDIT_URL,
  } = {},
) {
  const isEdit = Boolean(reqData?.isEdit && Array.isArray(reqData?.inputImages) && reqData.inputImages.length > 0)
  const targetUrl = isEdit ? editsUrl : generationsUrl
  const headers = buildAsbHeaders(cred, "application/json")

  let prompt = String(reqData?.prompt || "").trim()
  const payload = {
    prompt,
    model: reqData?.model || DEFAULT_IMAGE_MODEL_ID,
  }
  const n = Number(reqData?.n || 0)
  if (Number.isInteger(n) && n >= 1 && n <= 4) payload.n = n
  if (reqData?.size && typeof reqData.size === "string") payload.size = reqData.size.trim()
  const q = String(reqData?.quality || "").trim().toLowerCase()
  if (DIRECT_IMAGE_QUALITIES.has(q)) payload.quality = q
  const bg = String(reqData?.background || "").trim().toLowerCase()
  if (DIRECT_IMAGE_BACKGROUNDS.has(bg)) payload.background = bg
  const fmtRaw = String(reqData?.outputFormat || "").trim().toLowerCase()
  const fmt = fmtRaw === "jpg" ? "jpeg" : fmtRaw
  if (DIRECT_IMAGE_FORMATS.has(fmt)) payload.output_format = fmt
  if (reqData?.gif && typeof reqData.gif === "object" && !Array.isArray(reqData.gif)) {
    payload.gif = reqData.gif
  }

  if (isEdit) {
    const images = reqData.inputImages.map((url) => ({ image_url: url }))
    if (reqData.maskImage) {
      images.push({ image_url: reqData.maskImage })
      payload.prompt = `${prompt}\n\nNote: the final attached image is an edit mask; modify only the masked/transparent region and preserve the rest.`
    }
    payload.images = images
  }

  let res
  try {
    res = await fetchImpl(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
      redirect: "error",
    })
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") throw err
    const wrapped = new AsbRpcError(`Direct Codex Images network error: ${err?.message || String(err)}`, {
      httpStatus: 502,
      errorCode: "direct_image_network_error",
    })
    wrapped.allowDotFallback = true
    throw wrapped
  }

  const rawText = await res.text()
  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : null
  } catch {
    parsed = null
  }

  const retryAfter = res.headers?.get?.("retry-after") || undefined
  const activeLimit = res.headers?.get?.("x-codex-active-limit") || ""
  const requestId = res.headers?.get?.("x-codex-imagegen-request-id") || res.headers?.get?.("x-oai-request-id") || ""

  if (!res.ok) {
    const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null
    const msg =
      errObj?.message ||
      (typeof parsed?.detail === "string" ? parsed.detail : "") ||
      (typeof parsed?.message === "string" ? parsed.message : "") ||
      `Direct Codex Images HTTP ${res.status}`
    const rpcErr = new AsbRpcError(msg, {
      httpStatus: res.status,
      errorType: errObj?.type || undefined,
      errorCode: errObj?.code || undefined,
      param: errObj?.param || undefined,
      retryAfter,
      signIn: res.status === 401 ? "expired" : undefined,
      body: parsed ?? rawText.slice(0, 400),
    })
    // Fall back to DotCloud aeon_child on Cloudflare blocks (403), route/method changes (404/405),
    // upstream server failures (5xx), or non-JSON HTML error interstitials.
    // Do NOT fall back on real 400 policy/input errors, 401 expired auth, or 429 rate limits.
    const isNonJsonError = !parsed || typeof parsed !== "object"
    const isFallbackStatus = res.status === 403 || res.status === 404 || res.status === 405 || res.status >= 500
    rpcErr.allowDotFallback = Boolean(isFallbackStatus || (isNonJsonError && res.status !== 401 && res.status !== 429))
    throw rpcErr
  }

  if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) {
    const emptyErr = new AsbRpcError("Direct Codex Images returned an empty or non-JSON response", {
      httpStatus: 502,
      errorCode: "direct_image_empty",
      body: rawText.slice(0, 400),
    })
    emptyErr.allowDotFallback = true
    throw emptyErr
  }

  return {
    payload: parsed,
    meta: {
      route: "direct",
      endpoint: targetUrl,
      activeLimit,
      requestId,
      primaryUsedPercent: res.headers?.get?.("x-codex-primary-used-percent") || "",
      primaryWindowMinutes: res.headers?.get?.("x-codex-primary-window-minutes") || "",
    },
  }
}
