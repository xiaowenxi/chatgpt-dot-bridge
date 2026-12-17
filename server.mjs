import { diagnose, logEffortDowngrade, recentRequests } from "./lib/diagnostics.mjs"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from "node:zlib"
import {
  IMAGE_DISABLED_ERROR,
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  MAX_MODEL_CONTEXT_WINDOW,
  PROVIDER_ID,
  isImageGenerationModel,
  normalizeEffort,
  clampEffortForModel,
  normalizeServiceTier,
  stripProviderPrefix,
} from "./lib/constants.mjs"
import { StateStore, maskSecret } from "./lib/store.mjs"
import {
  createCredentialResolver,
  defaultCodexAuthPath,
  extractTokenMeta,
  readLocalCodexAuth,
} from "./lib/auth.mjs"
import {
  listLiveModels,
  readAccountRateLimits,
} from "./lib/aeon-client.mjs"
import { executeOrbitRequest, getOrbitStats, resolveOrbitEffort, OrbitClient, requestToPrompt } from "./lib/orbit-client.mjs"
import { defaultOrbitWorkspaceRoot, resolveOrbitToolsRoot } from "./lib/orbit-tools-bridge.mjs"
import {
  executeOrbitNativeResponse,
  resolveNativeEffort,
  orbitRoute,
} from "./lib/orbit-native-sidecar.mjs"
import {
  buildModelsListResponse,
  classifyProtocolError,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = path.join(HERE, "ui", "index.html")

function readReqBodyBuffer(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const done = (fn, val) => {
      if (settled) return
      settled = true
      fn(val)
    }
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        done(reject, new Error(`Request body exceeded ${maxBytes} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => done(resolve, Buffer.concat(chunks)))
    req.on("error", (err) => done(reject, err))
    req.on("aborted", () => done(reject, new Error("Request aborted by client")))
    req.on("close", () => {
      if (!req.complete) done(reject, new Error("Request closed before body completed"))
    })
  })
}

async function readReqBody(req, maxBytes = 10 * 1024 * 1024) {
  let buf = await readReqBodyBuffer(req, maxBytes)
  const encoding = String(req.headers["content-encoding"] || "").toLowerCase()
  if (encoding === "zstd") buf = zstdDecompressSync(buf)
  else if (encoding === "gzip") buf = gunzipSync(buf)
  else if (encoding === "deflate") buf = inflateSync(buf)
  else if (encoding === "br") buf = brotliDecompressSync(buf)
  return buf.toString("utf8")
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || "").toLowerCase())
}

function ownOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`])
}

function ownHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
}

// Browsers attach Origin to cross-origin requests; any page the user visits could otherwise
// spend the signed-in ChatGPT account or read the UI token through this loopback service.
// Only this service's own origin is trusted. "null" is what Magpie's sandboxed page/panel sends:
// it may read /health, and call /api/ui/* (still gated by the UI token, which the HTML at "/"
// never exposes to a "null" origin).
function nullOriginAllowed(req) {
  return !!(req?._dotPublic || req?._dotUiApi)
}

function corsOriginHeader(req) {
  const origin = req?.headers?.origin
  if (!origin) return undefined
  if (req?._dotOwnOrigins?.has(String(origin).toLowerCase())) return origin
  if (origin === "null" && nullOriginAllowed(req)) return "null"
  return undefined
}

function corsHeaders(req, extra = {}) {
  const allow = corsOriginHeader(req)
  const headers = { Vary: "Origin", ...extra }
  if (allow) {
    headers["Access-Control-Allow-Origin"] = allow
    headers["Access-Control-Allow-Headers"] =
      "Authorization, Content-Type, X-Api-Key, X-UI-Token, X-Codex-Service-Tier, X-Codex-Context-Window, X-Codex-Reasoning-Effort, Anthropic-Version"
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
  }
  return headers
}

function sendJSON(res, status, data, req = res._dotReq, extraHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, corsHeaders(req, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  }))
  res.end(body)
}

function waitForDrainOrClose(nodeRes) {
  return new Promise((resolve) => {
    const cleanup = () => {
      nodeRes.off("drain", onDone)
      nodeRes.off("close", onDone)
      nodeRes.off("error", onDone)
    }
    const onDone = () => {
      cleanup()
      resolve()
    }
    nodeRes.once("drain", onDone)
    nodeRes.once("close", onDone)
    nodeRes.once("error", onDone)
  })
}

async function pipeWebResponse(webRes, nodeRes, req) {
  const headers = corsHeaders(req)
  webRes.headers.forEach((v, k) => {
    headers[k] = v
  })
  nodeRes.writeHead(webRes.status, headers)

  if (!webRes.body) {
    nodeRes.end()
    return
  }

  const reader = webRes.body.getReader()
  let finished = false
  try {
    while (true) {
      if (nodeRes.writableEnded || nodeRes.destroyed) break
      const { value, done } = await reader.read()
      if (done) {
        finished = true
        break
      }
      if (!nodeRes.writableEnded && !nodeRes.destroyed) {
        const ok = nodeRes.write(Buffer.from(value))
        if (!ok) {
          await waitForDrainOrClose(nodeRes)
        }
      }
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {})
    }
    try {
      reader.releaseLock()
    } catch {}
    if (!nodeRes.writableEnded && !nodeRes.destroyed) nodeRes.end()
  }
}

function extractCallerToken(req) {
  const auth = String(req.headers.authorization || "")
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim()
  if (req.headers["x-api-key"]) return String(req.headers["x-api-key"]).trim()
  return ""
}

export function createDotGateway({
  port = DEFAULT_LOCAL_PORT,
  host = DEFAULT_LOCAL_HOST,
  statePath,
  fetchImpl = fetch,
  orbitEffort,
  orbitClient,
  orbitToolsRoot = process.env.CHATGPT_DOT_ORBIT_ROOT,
} = {}) {
  const store = new StateStore(statePath, port)
  const resolveUpstreamCredential = createCredentialResolver()
  const uiToken = crypto.randomBytes(16).toString("hex")
  const loopbackOnly = isLoopbackHost(host)
  let allowedOrigins = ownOrigins(port)
  let allowedHosts = ownHosts(port)
  const setBoundPort = (p) => {
    allowedOrigins = ownOrigins(p)
    allowedHosts = ownHosts(p)
  }

  const refreshedLogins = new WeakMap()
  async function getUpstreamCred(signal) {
    const manual = store.get().upstreamAuth
    if (manual && manual.accessToken) {
      const resolved = await resolveUpstreamCredential(
        {
          type: manual.refreshToken ? "oauth" : "api",
          access: manual.accessToken,
          key: manual.accessToken,
          refresh: manual.refreshToken || "",
          expires: manual.expires || 0,
          accountId: manual.accountId || "",
          metadata: {
            accountId: manual.accountId || "",
            email: manual.email || "",
            plan: manual.plan || "",
            userId: manual.userId || "",
            isFedramp: Boolean(manual.isFedramp),
            idToken: manual.idToken || "",
            source: manual.source || "manual",
          },
        },
        { fetchImpl, signal },
      )
      const current = store.get().upstreamAuth
      // Concurrent callers can share the OAuth response and its single writeback.
      if (current !== manual) return current && refreshedLogins.get(manual) === current ? resolved : null
      if (resolved?.refreshed) {
        store.update({
          upstreamAuth: {
            ...manual,
            accessToken: resolved.accessToken,
            refreshToken: resolved.refreshToken || manual.refreshToken || "",
            idToken: resolved.idToken || manual.idToken || "",
            accountId: resolved.accountId || manual.accountId || "",
            email: resolved.email || manual.email || "",
            plan: resolved.plan || manual.plan || "",
            userId: resolved.userId || manual.userId || "",
            isFedramp: Boolean(resolved.isFedramp || manual.isFedramp),
            expires: resolved.expires || manual.expires || 0,
          },
        })
        refreshedLogins.set(manual, store.get().upstreamAuth)
      }
      return resolved
    }
    return resolveUpstreamCredential(null)
  }

  async function upstreamSummary(signal) {
    const cred = await getUpstreamCred(signal).catch(() => null)
    if (!cred) {
      return {
        connected: false,
        source: "none",
        codexAuthPath: defaultCodexAuthPath(),
        codexAuthExists: fs.existsSync(defaultCodexAuthPath()),
      }
    }
    return {
      connected: true,
      source: store.get().upstreamAuth?.source || "manual",
      email: cred.email || "",
      accountId: cred.accountId || "",
      plan: cred.plan || "",
      expires: cred.expires || 0,
      maskedToken: maskSecret(cred.accessToken),
      codexAuthPath: defaultCodexAuthPath(),
      codexAuthExists: fs.existsSync(defaultCodexAuthPath()),
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`)
    const pathname = url.pathname.replace(/\/+$/, "") || "/"
    const method = (req.method || "GET").toUpperCase()
    const livePort = server.address()?.port || port
    if (!allowedHosts.has(`127.0.0.1:${livePort}`)) setBoundPort(livePort)
    req._dotOwnOrigins = allowedOrigins
    res._dotReq = req
    req._dotPublic = pathname === "/health" || pathname === "/health.svg"
    req._dotUiApi = pathname.startsWith("/api/ui/")

    // DNS rebinding: a rebound page shares our origin, so the Host header must be ours too.
    if (loopbackOnly && !allowedHosts.has(String(req.headers.host || "").toLowerCase())) {
      return sendJSON(res, 403, { error: { message: "Forbidden host", type: "forbidden" } })
    }
    const origin = req.headers.origin
    if (origin && !allowedOrigins.has(String(origin).toLowerCase()) && !(origin === "null" && nullOriginAllowed(req))) {
      return sendJSON(res, 403, { error: { message: "Forbidden origin", type: "forbidden" } })
    }

    if (method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req))
      res.end()
      return
    }

    const reqCtl = new AbortController()
    // Note: in Node HTTP servers, `req.on("close")` fires once the request body finishes reading,
    // so abort only when the underlying response socket closes before the response completes.
    res.on("close", () => {
      if (!res.writableEnded) reqCtl.abort()
    })

    try {
      // --- Health ---
      if (method === "GET" && pathname === "/health") {
        const up = await upstreamSummary(reqCtl.signal)
        return sendJSON(res, 200, {
          ok: true,
          provider: PROVIDER_ID,
          pid: process.pid,
          enabled: store.get().enabled,
          defaultEffort: normalizeEffort(store.get().defaultEffort, "max"),
          defaultServiceTier: store.get().defaultServiceTier || "default",
          maxContextWindow: store.get().maxContextWindow !== false,
          port,
          upstream: { connected: up.connected, source: up.source },
        }, req)
      }

      // Lightweight CSP-friendly readiness probe for Magpie plugin page (_magpie/service/health.svg)
      if (method === "GET" && pathname === "/health.svg") {
        res.writeHead(200, corsHeaders(req, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        }))
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
        return
      }

      // --- UI HTML ---
      if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/ui")) {
        let html = fs.readFileSync(UI_HTML_PATH, "utf8")
        html = html.replace("__UI_TOKEN_PLACEHOLDER__", uiToken)
        res.writeHead(200, corsHeaders(req, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        }))
        res.end(html)
        return
      }

      // --- UI Control API (CSRF-guarded by per-process uiToken) ---
      if (pathname.startsWith("/api/ui/")) {
        const hdrToken = String(req.headers["x-ui-token"] || url.searchParams.get("token") || "")
        if (hdrToken !== uiToken) {
          return sendJSON(res, 403, { error: "Invalid UI token" })
        }

        if (method === "GET" && pathname === "/api/ui/diagnostics") {
          return sendJSON(res, 200, recentRequests(), req)
        }

        if (method === "GET" && pathname === "/api/ui/state") {
          const up = await upstreamSummary(reqCtl.signal)
          let rateLimits = null
          if (up.connected) {
            const cred = await getUpstreamCred(reqCtl.signal).catch(() => null)
            if (cred) {
              try {
                rateLimits = await readAccountRateLimits(cred, { fetchImpl, signal: reqCtl.signal })
                up.verified = true
              } catch (err) {
                up.verified = false
                up.error = err?.message || String(err)
              }
            }
          }
          return sendJSON(res, 200, {
            state: store.publicView(),
            upstream: up,
            rateLimits,
          })
        }

        if (method === "POST" && pathname === "/api/ui/state") {
          const raw = await readReqBody(req)
          const patch = raw ? JSON.parse(raw) : {}
          store.update(patch)
          return sendJSON(res, 200, { ok: true, state: store.publicView() })
        }

        if (method === "POST" && pathname === "/api/ui/auth/sync-local") {
          const local = readLocalCodexAuth()
          if (!local) {
            return sendJSON(res, 404, { error: `未找到本地 Codex 登录文件: ${defaultCodexAuthPath()}` })
          }
          const models = await listLiveModels(local, { fetchImpl, signal: reqCtl.signal })
          store.update({
            upstreamAuth: {
              accessToken: local.accessToken,
              refreshToken: "",
              idToken: local.idToken || "",
              accountId: local.accountId || "",
              email: local.email || "",
              plan: local.plan || "",
              userId: local.userId || "",
              isFedramp: Boolean(local.isFedramp),
              expires: local.expires || 0,
              source: "codex-cli",
            },
          })
          if (models.length) store.syncModels(models)
          const rateLimits = await readAccountRateLimits(local, { fetchImpl, signal: reqCtl.signal }).catch(() => null)
          return sendJSON(res, 200, {
            ok: true,
            upstream: await upstreamSummary(reqCtl.signal),
            modelsCount: models.length,
            rateLimits,
            state: store.publicView(),
          })
        }

        if (method === "POST" && pathname === "/api/ui/auth/manual") {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const accessToken = String(body.accessToken || "").trim()
          if (!accessToken) {
            store.update({ upstreamAuth: null })
            return sendJSON(res, 200, { ok: true, upstream: await upstreamSummary(reqCtl.signal) })
          }
          const meta = extractTokenMeta(accessToken, "", String(body.accountId || "").trim())
          const cred = {
            accessToken,
            refreshToken: String(body.refreshToken || "").trim(),
            accountId: meta.accountId,
            email: meta.email,
            plan: meta.plan,
            userId: meta.userId,
            isFedramp: Boolean(meta.isFedramp),
            expires: meta.expires,
            source: "manual",
          }
          await listLiveModels(cred, { fetchImpl, signal: reqCtl.signal })
          store.update({ upstreamAuth: cred })
          return sendJSON(res, 200, {
            ok: true,
            upstream: await upstreamSummary(reqCtl.signal),
          })
        }

        if (method === "POST" && pathname === "/api/ui/accounts") {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const acct = store.addAccount(body.key, body.label)
          return sendJSON(res, 200, { ok: true, account: acct, state: store.publicView() })
        }

        if (method === "PUT" && pathname.startsWith("/api/ui/accounts/")) {
          const id = decodeURIComponent(pathname.slice("/api/ui/accounts/".length))
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const acct = store.updateAccount(id, body)
          return sendJSON(res, 200, { ok: true, account: acct, state: store.publicView() })
        }

        if (method === "DELETE" && pathname.startsWith("/api/ui/accounts/")) {
          const id = decodeURIComponent(pathname.slice("/api/ui/accounts/".length))
          store.removeAccount(id)
          return sendJSON(res, 200, { ok: true, state: store.publicView() })
        }

        if (method === "POST" && pathname === "/api/ui/models/refresh") {
          const cred = await getUpstreamCred(reqCtl.signal)
          if (!cred) return sendJSON(res, 401, { error: "尚未连接 Codex 上游凭据（请先同步 ~/.codex/auth.json 或粘贴 Token）" })
          const live = await listLiveModels(cred, { fetchImpl, signal: reqCtl.signal })
          if (live.length > 0) store.syncModels(live)
          return sendJSON(res, 200, {
            ok: true,
            count: live.length,
            state: store.publicView(),
          })
        }

        if (method === "POST" && pathname === "/api/ui/models/add") {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          if (isImageGenerationModel(body.id)) return sendJSON(res, 400, { error: IMAGE_DISABLED_ERROR.message })
          const entry = store.addCustomModel(body.id, body.displayName)
          return sendJSON(res, 200, { ok: true, model: entry, state: store.publicView() })
        }

        const streaming = pathname === "/api/ui/test-stream"
        if (method === "POST" && (streaming || pathname === "/api/ui/detect-protocol")) {
          const body = JSON.parse((await readReqBody(req)) || "{}")
          const state = store.get()
          const preferred = state.models.find(m => m.selected)?.id || "gpt-6.2-sol"
          const model = stripProviderPrefix(body.model || (streaming ? "gpt-6.2-astra" : preferred))
          if (isImageGenerationModel(model)) return sendJSON(res, 400, { error: IMAGE_DISABLED_ERROR.message })
          const cred = await getUpstreamCred(reqCtl.signal)
          if (!cred) return sendJSON(res, 401, { error: "未检测到 Codex 上游登录凭据" })
          const requestedEffort = normalizeEffort(body.effort, streaming ? state.defaultEffort : "low")
          const effort = clampEffortForModel(model, requestedEffort)
          logEffortDowngrade("orbit", model, requestedEffort, effort)
          const serviceTier = normalizeServiceTier(body.serviceTier ?? body.service_tier,
            normalizeServiceTier(state.defaultServiceTier, null))
          const prompt = streaming
            ? requestToPrompt("responses", {
                instructions: body.systemPrompt,
                input: String(body.prompt || "").trim() || "Reply with exactly: PONG",
              })
            : "Write a concise 40-word technical explanation of TCP three-way handshake."
          if (streaming) {
            res.writeHead(200, corsHeaders(req, {
              "Content-Type": "application/x-ndjson; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
            }))
          }
          const start = Date.now()
          const writeLine = event => {
            if (streaming && !res.writableEnded) res.write(JSON.stringify({ ...event, elapsedMs: Date.now() - start }) + "\n")
          }
          let firstTextAt
          let lastTextAt
          const onDelta = delta => {
            lastTextAt = Date.now()
            firstTextAt ??= lastTextAt
            writeLine({ type: "text_delta", delta })
          }
          // Each probe gets its own thread, isolated from ongoing conversations.
          const client = orbitClient ?? new OrbitClient(cred, {
            effort, serviceTier,
            contextWindow: state.maxContextWindow !== false ? MAX_MODEL_CONTEXT_WINDOW : null,
          })
          try {
            const parsed = { model, protocol: "responses", explicitEffort: !!body.effort, requestedEffort }
            const signal = reqCtl.signal
            const { text } = await diagnose(streaming ? "流式测速" : "协议检测", parsed, "Orbit 文本", effort, signal,
              () => client.chat({ model, prompt, signal, onDelta }))
            if (firstTextAt == null && text) onDelta(text)
            const latencyMs = Date.now() - start
            const ttftMs = firstTextAt == null ? latencyMs : firstTextAt - start
            const genMs = lastTextAt - firstTextAt || latencyMs - ttftMs
            const outputTokens = text ? Math.max(1, Math.round(text.length / 3.5)) : 0
            const tokensPerSec = genMs > 0 ? Number((outputTokens * 1000 / genMs).toFixed(1)) : null
            const result = {
              ok: true, transport: "orbit", model, effort, serviceTier: serviceTier || "default",
              latencyMs, ttftMs, genMs, outputTokens, tokensPerSec, estimated: true, usage: null,
            }
            store.recordModelTest(model, { ...result, text: text.slice(0, 80) })
            if (!streaming) {
              return sendJSON(res, 200, {
                ...result, recommendedProtocol: "responses", supportedProtocols: ["responses", "chat", "anthropic"],
                requestedServiceTier: result.serviceTier, appliedServiceTier: null,
                threadId: client.threadId || "", reply: text, state: store.publicView(),
              })
            }
            writeLine({ type: "turn_completed", effectiveModel: model })
            writeLine({ type: "summary", ...result, text, reasoning: "" })
          } catch (err) {
            const error = err?.message || String(err)
            store.recordModelTest(model, { ok: false, error, latencyMs: Date.now() - start })
            if (!streaming) return sendJSON(res, 502, { ok: false, error, state: store.publicView() })
            writeLine({ type: "error", message: error })
          } finally {
            if (!orbitClient) client.close()
            if (streaming && !res.writableEnded) res.end()
          }
          return
        }

        return sendJSON(res, 404, { error: `Unknown UI route: ${method} ${pathname}` })
      }

      // --- Standard OpenAI / Anthropic Compatible API Routes ---
      if (!store.get().enabled) {
        return sendJSON(res, 503, { error: { message: "ChatGPT Dot provider is currently disabled", type: "service_unavailable" } })
      }

      const callerToken = extractCallerToken(req)
      if (!store.isValidCallerKey(callerToken, { force: !loopbackOnly })) {
        return sendJSON(res, 401, { error: { message: "Invalid ChatGPT Dot caller API key", type: "authentication_error" } })
      }

      if (method === "POST" && /^\/(?:v1\/)?images\/(?:generations|edits)\/?$/i.test(pathname)) {
        return sendJSON(res, 400, { error: IMAGE_DISABLED_ERROR }, req)
      }

      const cred = await getUpstreamCred(reqCtl.signal)
      if (!cred) {
        return sendJSON(res, 401, {
          error: {
            message: "ChatGPT Dot is not signed in. Open the ChatGPT Dot console and import your Codex login or set a token.",
            type: "authentication_error",
          },
        })
      }

      // Behind the caller-key gate: Orbit call stats only, never Codex 5h/7d quota.
      if (method === "GET" && pathname === "/v1/dot/usage") {
        return sendJSON(res, 200, { transport: "orbit", orbit: getOrbitStats() }, req)
      }

      if (method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
        const live = await listLiveModels(cred, { fetchImpl, signal: reqCtl.signal }).catch(() => [])
        if (live.length) store.syncModels(live)
        const s = store.get()
        const selected = s.models.filter((m) => m.selected)
        const list = selected.length ? selected : s.models.length ? s.models : DEFAULT_MODELS
        return sendJSON(res, 200, buildModelsListResponse(list, { maxContextWindow: s.maxContextWindow !== false }))
      }

      if (method === "POST" && (pathname === "/v1/responses/compact" || pathname === "/responses/compact")) {
        return sendJSON(res, 404, {
          error: {
            message: "Server-side /responses/compact is not supported by ChatGPT Dot; fall back to local history compaction.",
            type: "invalid_request_error",
            code: "unsupported_endpoint",
          },
        }, req)
      }

      if (
        method === "POST" &&
        (pathname === "/v1/responses" ||
          pathname === "/v1/v1/responses" ||
          pathname === "/responses" ||
          pathname === "/v1/chat/completions" ||
          pathname === "/v1/v1/chat/completions" ||
          pathname === "/chat/completions" ||
          pathname === "/v1/messages" ||
          pathname === "/v1/v1/messages" ||
          pathname === "/messages")
      ) {
        const raw = await readReqBody(req, 32 * 1024 * 1024)
        let body
        try {
          body = raw ? JSON.parse(raw) : {}
        } catch {
          return sendJSON(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }

        const s = store.get()
        const defaults = {
          defaultEffort: normalizeEffort(s.defaultEffort, "max"),
          headerEffort: req.headers["x-codex-reasoning-effort"],
          defaultServiceTier: normalizeServiceTier(s.defaultServiceTier, null),
          headerServiceTier: req.headers["x-codex-service-tier"],
          modelContextWindow: s.maxContextWindow !== false ? MAX_MODEL_CONTEXT_WINDOW : null,
          headerContextWindow: req.headers["x-codex-context-window"],
          reasoningSummary: s.reasoningSummary !== false,
        }

        let parsed
        if (pathname.endsWith("/responses")) parsed = parseResponsesRequest(body, defaults)
        else if (pathname.endsWith("/messages")) parsed = parseAnthropicRequest(body, defaults)
        else parsed = parseChatRequest(body, defaults)

        const proto = pathname.endsWith("/responses") ? "responses" : pathname.endsWith("/messages") ? "anthropic" : "chat"
        const route = orbitRoute(proto, body, parsed.outputSchemaError)
        if (route.blocked) {
          const blocked = await diagnose("直连", parsed, "Orbit 拦截", null, reqCtl.signal,
            () => Response.json(route.blocked, { status: 400 }))
          return await pipeWebResponse(blocked, res, req)
        }
        const useConfiguredEffort = parsed.explicitEffort || ["ultra", "persistent"].includes(s.defaultEffort)
        const directEffort = useConfiguredEffort ? parsed.requestedEffort : undefined
        if (route.native) {
          let configuredRoot = orbitToolsRoot
          if (!configuredRoot) {
            try {
              configuredRoot = defaultOrbitWorkspaceRoot()
            } catch {}
          }
          const root = resolveOrbitToolsRoot(body, configuredRoot)
          const orbitRes = await diagnose("直连", parsed, "Orbit 工具", resolveNativeEffort(body, directEffort), reqCtl.signal,
            () => executeOrbitNativeResponse({
              body, cred,
              threadId: req.headers["thread-id"],
              sessionId: req.headers["session-id"],
              orbitOptions: { effort: directEffort, serviceTier: parsed.serviceTier, contextWindow: parsed.modelContextWindow },
              root,
              signal: reqCtl.signal,
            }))
          await pipeWebResponse(orbitRes, res, req)
          return
        }
        const requestedEffort = directEffort ?? resolveOrbitEffort(orbitEffort ?? s.orbitEffort)
        const textEffort = clampEffortForModel(parsed.model, requestedEffort)
        logEffortDowngrade("orbit", parsed.model, requestedEffort, textEffort)
        const orbitRes = await diagnose("直连", parsed, "Orbit 文本", textEffort, reqCtl.signal,
          onComplete => executeOrbitRequest({
            protocol: proto, body, cred, client: orbitClient, signal: reqCtl.signal,
            effort: textEffort, serviceTier: parsed.serviceTier, contextWindow: parsed.modelContextWindow, onComplete,
          }))
        await pipeWebResponse(orbitRes, res, req)
        return
      }

      return sendJSON(res, 404, { error: { message: `Not found: ${method} ${pathname}`, type: "not_found" } })
    } catch (err) {
      if (!res.headersSent) {
        if (pathname.startsWith("/api/ui/")) {
          const status = err?.httpStatus && err.httpStatus >= 400 && err.httpStatus < 600 ? err.httpStatus : 500
          sendJSON(res, status, { error: err?.message || String(err) }, req)
          return
        }
        const proto = pathname.endsWith("/messages") ? "anthropic" : pathname.endsWith("/responses") ? "responses" : "chat"
        const info = classifyProtocolError(proto, err)
        const extraHeaders = info.retryAfter ? { "Retry-After": info.retryAfter } : {}
        if (proto === "anthropic") {
          sendJSON(res, info.httpStatus, { type: "error", error: { type: info.type, message: info.message } }, req, extraHeaders)
        } else {
          sendJSON(
            res,
            info.httpStatus,
            {
              error: {
                message: info.message,
                type: info.type,
                code: info.code,
                ...(info.param ? { param: info.param } : {}),
              },
            },
            req,
            extraHeaders,
          )
        }
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  return { server, store, uiToken, port, host, setBoundPort }
}

export async function startServer({
  port = Number(process.env.CODEX_AEON_PORT || DEFAULT_LOCAL_PORT),
  host = process.env.CODEX_AEON_HOST || DEFAULT_LOCAL_HOST,
  statePath,
  silentOnBusy = false,
  retryOnBusy = true,
  retryInitialAttempts = 5,
  retryInitialDelayMs = 200,
  retryPollMs = 1500,
  busyRetries,
  busyRetryDelayMs,
  releaseOnStdinEnd = false,
  orbitToolsRoot,
} = {}) {
  const actualPort = Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_LOCAL_PORT
  const initAttempts =
    busyRetries !== undefined ? Math.max(1, Number(busyRetries) + 1) : Math.max(1, Number(retryInitialAttempts) || 5)
  const initDelayMs =
    busyRetryDelayMs !== undefined ? Math.max(20, Number(busyRetryDelayMs) || 200) : Math.max(20, Number(retryInitialDelayMs) || 200)

  const tryBindFresh = () =>
    new Promise((resolve, reject) => {
      const candidate = createDotGateway({ port: actualPort, host, statePath, orbitToolsRoot })
      const onError = (err) => {
        candidate.server.off("listening", onListening)
        try {
          candidate.server.close()
        } catch {}
        reject(err)
      }
      const onListening = () => {
        candidate.server.off("error", onError)
        resolve(candidate)
      }
      candidate.server.once("error", onError)
      candidate.server.once("listening", onListening)
      candidate.server.listen(actualPort, host)
    })

  let gw = null
  let reused = false
  let listening = false
  const attempts = silentOnBusy && retryOnBusy ? initAttempts : 1
  for (let i = 0; i < attempts; i++) {
    try {
      gw = await tryBindFresh()
      listening = true
      break
    } catch (err) {
      if (err?.code === "EADDRINUSE" && silentOnBusy) {
        if (i + 1 < attempts) {
          await new Promise((r) => setTimeout(r, initDelayMs))
          continue
        }
        reused = true
        gw = createDotGateway({ port: actualPort, host, statePath, orbitToolsRoot })
        break
      }
      throw err
    }
  }

  let stopped = false
  let reclaimTimer = null
  let claiming = false

  const clearReclaimTimer = () => {
    if (reclaimTimer) {
      clearInterval(reclaimTimer)
      reclaimTimer = null
    }
  }

  const handle = {
    ...gw,
    port: gw.server.address()?.port ?? actualPort,
    get listening() {
      return listening && Boolean(handle.server?.listening)
    },
    get reused() {
      return !this.listening
    },
  }

  const attemptReclaim = async () => {
    if (stopped || handle.listening || actualPort <= 0) return handle.listening
    if (claiming) return false
    claiming = true
    try {
      const bound = await tryBindFresh()
      if (stopped) {
        bound.server.close()
        clearReclaimTimer()
        return false
      }
      handle.server = bound.server
      handle.store = bound.store
      handle.uiToken = bound.uiToken
      handle.port = bound.server.address()?.port ?? actualPort
      listening = true
      reused = false
      clearReclaimTimer()
      return true
    } catch (err) {
      if (err?.code !== "EADDRINUSE") clearReclaimTimer()
      return false
    } finally {
      claiming = false
    }
  }

  const scheduleReclaim = () => {
    if (!retryOnBusy || stopped || handle.listening || reclaimTimer || actualPort <= 0) return
    reclaimTimer = setInterval(() => {
      attemptReclaim().catch(() => {})
    }, Math.max(100, Number(retryPollMs) || 1500))
    reclaimTimer.unref?.()
  }

  handle.ensureListening = () => {
    if (stopped || handle.listening) return Promise.resolve(handle.listening)
    scheduleReclaim()
    return attemptReclaim().catch(() => false)
  }

  handle.stop = () => {
    stopped = true
    listening = false
    clearReclaimTimer()
    try {
      handle.server?.closeAllConnections?.()
      handle.server?.close?.()
    } catch {}
  }

  // Inside Magpie's plugin host (silentOnBusy or releaseOnStdinEnd), close the local HTTP server
  // when the host's stdin pipe ends on reload so the replacement host can reclaim the port immediately.
  if ((silentOnBusy || releaseOnStdinEnd) && process.stdin && !process.stdin.isTTY && !process.stdin.readableEnded && typeof process.stdin.once === "function") {
    process.stdin.once("end", handle.stop)
    process.stdin.once("close", handle.stop)
  }

  if (reused && silentOnBusy && retryOnBusy && actualPort > 0) {
    scheduleReclaim()
  }

  return handle
}

// Standalone launch: `node server.mjs` or `bun server.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer()
    .then(({ host, port, store }) => {
      console.log(`[codex-aeon] Gateway & Test UI listening on http://${host}:${port}/`)
      console.log(`[codex-aeon] OpenAI Responses / Chat Base URL: http://${host}:${port}/v1`)
      console.log(`[codex-aeon] Active caller key: ${store.activeCallerKey()}`)
    })
    .catch((err) => {
      console.error("[codex-aeon] Failed to start server:", err?.message || err)
      process.exit(1)
    })
}
