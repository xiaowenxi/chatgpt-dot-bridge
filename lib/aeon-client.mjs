import {
  ASB_GRPC_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  isConversationModel,
  DISPLAY_PREFIX,
  MAX_MODEL_CONTEXT_WINDOW,
  RPC_METHODS,
  VALID_EFFORTS,
  modelEfforts,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.mjs"
import { extractTokenMeta, sanitizeUpstreamAccountId } from "./auth.mjs"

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

async function callAsbUnary(method, request, cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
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
    .filter((m) => m && !m.hidden && (m.id || m.model) && isConversationModel(m, m.id || m.model))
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
