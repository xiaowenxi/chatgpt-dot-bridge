import { diagnose, recentRequests } from "./lib/diagnostics.mjs"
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
  DEFAULT_IMAGE_MODELS,
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  MAX_MODEL_CONTEXT_WINDOW,
  PROVIDER_ID,
  isImageGenerationModel,
  normalizeEffort,
  clampEffortForModel,
  normalizeServiceTier,
  resolveImageBackendModel,
  stripProviderPrefix,
} from "./lib/constants.mjs"
import { StateStore, maskSecret } from "./lib/store.mjs"
import {
  defaultCodexAuthPath,
  extractTokenMeta,
  readLocalCodexAuth,
  resolveUpstreamCredential,
} from "./lib/auth.mjs"
import {
  AeonChildSessionManager,
  executeAeonChildStream,
  listLiveModels,
  readAccountRateLimits,
} from "./lib/aeon-client.mjs"
import { executeOrbitRequest, getOrbitStats, resolveOrbitEffort, resolveOrbitMode } from "./lib/orbit-client.mjs"
import { defaultOrbitWorkspaceRoot, resolveOrbitToolsRoot } from "./lib/orbit-tools-bridge.mjs"
import {
  executeOrbitNativeResponse,
  resolveNativeEffort,
  orbitRoute,
} from "./lib/orbit-native-sidecar.mjs"
import {
  buildModelsListResponse,
  classifyProtocolError,
  executeImageGenerationRequest,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseImageRequestPayload,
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
      "Authorization, Content-Type, X-Api-Key, X-UI-Token, X-Codex-Service-Tier, X-Codex-Context-Window, X-Codex-Reasoning-Effort, X-Codex-Image-Backend, X-Codex-Image-Route, Anthropic-Version"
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
  sessionManager = new AeonChildSessionManager(),
  orbitMode,
  orbitEffort,
  orbitClient,
  orbitLegacyFallback,
  orbitToolsRoot = process.env.CHATGPT_DOT_ORBIT_ROOT,
} = {}) {
  const store = new StateStore(statePath, port)
  const uiToken = crypto.randomBytes(16).toString("hex")
  const loopbackOnly = isLoopbackHost(host)
  let allowedOrigins = ownOrigins(port)
  let allowedHosts = ownHosts(port)
  const setBoundPort = (p) => {
    allowedOrigins = ownOrigins(p)
    allowedHosts = ownHosts(p)
  }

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
      }
      return resolved
    }
    return null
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
          const prevMaxCtx = store.get().maxContextWindow !== false
          store.update(patch)
          if ((store.get().maxContextWindow !== false) !== prevMaxCtx) {
            sessionManager.standby = []
          }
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
          sessionManager.clear()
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
            sessionManager.clear()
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
          sessionManager.clear()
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
          const entry = store.addCustomModel(body.id, body.displayName)
          return sendJSON(res, 200, { ok: true, model: entry, state: store.publicView() })
        }

        if (method === "POST" && pathname === "/api/ui/detect-protocol") {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const cred = await getUpstreamCred(reqCtl.signal)
          if (!cred) return sendJSON(res, 401, { error: "未检测到 Codex 上游登录凭据" })
          const s = store.get()
          const model = stripProviderPrefix(
            body.model || s.models.find((m) => m.selected)?.id || "gpt-6.2-sol",
          )
          const isImageModel = isImageGenerationModel(model)
          const probeModel = isImageModel ? resolveImageBackendModel(model) : model
          const effort = normalizeEffort(body.effort, "low")
          const defaultTier = normalizeServiceTier(s.defaultServiceTier, null)
          const rawTier = body.serviceTier !== undefined ? body.serviceTier : body.service_tier
          const requestedServiceTier = normalizeServiceTier(rawTier, defaultTier)
          let appliedServiceTier = requestedServiceTier
          const t0 = Date.now()
          let ttft = null
          let firstTextAt = null
          let lastTextAt = null
          let text = ""
          let effectiveModel = probeModel
          let threadId = ""
          let usage = null
          try {
            for await (const ev of executeAeonChildStream(cred, {
              model: probeModel,
              effort,
              serviceTier: requestedServiceTier,
              modelContextWindow: s.maxContextWindow !== false ? MAX_MODEL_CONTEXT_WINDOW : null,
              inputItems: [{ text: { text: "Write a concise 40-word technical explanation of TCP three-way handshake." } }],
              reasoningSummary: false,
              warmPool: s.warmThreadPool,
              sessionManager,
              fetchImpl,
              signal: reqCtl.signal,
            })) {
              if (ev.type === "thread_ready") {
                threadId = ev.threadId
                if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
              }
              if (ev.type === "text_delta") {
                const now = Date.now()
                if (ttft === null) ttft = now - t0
                if (firstTextAt === null) firstTextAt = now
                lastTextAt = now
                text += ev.delta
              }
              if (ev.type === "agent_message_completed" && !text && ev.text) text = ev.text
              if (ev.type === "token_usage") usage = ev.usage
              if (ev.type === "turn_completed") {
                usage = ev.usage || usage
                effectiveModel = ev.effectiveModel || effectiveModel
                if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
                if (ev.error) throw new Error(ev.error)
              }
            }
            const totalMs = Date.now() - t0
            const ttftMs = ttft ?? totalMs
            const outputTokens = Number(usage?.outputTokens || 0) || (text ? Math.max(1, Math.round(text.length / 3.5)) : 0)
            const genMs =
              firstTextAt !== null && lastTextAt !== null && lastTextAt > firstTextAt
                ? lastTextAt - firstTextAt
                : Math.max(1, totalMs - ttftMs)
            const tokensPerSec = outputTokens > 0 && genMs > 0 ? Number((outputTokens / (genMs / 1000)).toFixed(1)) : null
            store.recordModelTest(model, {
              ok: true,
              latencyMs: totalMs,
              ttftMs,
              outputTokens,
              tokensPerSec,
              effort,
              serviceTier: appliedServiceTier || "default",
              text: text.slice(0, 80),
            })
            return sendJSON(res, 200, {
              ok: true,
              recommendedProtocol: isImageModel ? "images" : "responses",
              supportedProtocols: isImageModel ? ["images"] : ["responses", "chat", "anthropic"],
              model: isImageModel ? model : effectiveModel,
              ...(isImageModel ? { backendModel: effectiveModel } : {}),
              effort,
              requestedServiceTier: requestedServiceTier || "default",
              appliedServiceTier: appliedServiceTier || "default",
              threadId,
              ttftMs,
              latencyMs: totalMs,
              genMs,
              outputTokens,
              tokensPerSec,
              reply: text,
              usage,
              state: store.publicView(),
            })
          } catch (err) {
            store.recordModelTest(model, { ok: false, error: err?.message || String(err), latencyMs: Date.now() - t0 })
            return sendJSON(res, 502, {
              ok: false,
              error: err?.message || String(err),
              state: store.publicView(),
            })
          }
        }

        // Streaming live test console endpoint (NDJSON events with raw Attach frame visibility)
        if (method === "POST" && pathname === "/api/ui/test-stream") {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const cred = await getUpstreamCred(reqCtl.signal)
          if (!cred) return sendJSON(res, 401, { error: "未检测到 Codex 上游登录凭据" })

          const s = store.get()
          const model = stripProviderPrefix(body.model || "gpt-6.2-astra")
          const streamModel = isImageGenerationModel(model) ? resolveImageBackendModel(model) : model
          const effort = normalizeEffort(body.effort, s.defaultEffort || "max")
          const defaultTier = normalizeServiceTier(s.defaultServiceTier, null)
          const rawTier = body.serviceTier !== undefined ? body.serviceTier : body.service_tier
          const requestedServiceTier = normalizeServiceTier(rawTier, defaultTier)
          let appliedServiceTier = requestedServiceTier
          const prompt = String(body.prompt || "Reply with exactly: PONG").trim() || "Reply with exactly: PONG"
          const reasoningSummary = body.reasoningSummary !== false
          const warmPool = body.warmPool !== false

          res.writeHead(200, corsHeaders(req, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          }))

          const writeLine = (obj) => {
            if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`)
          }

          const t0 = Date.now()
          let ttft = null
          let text = ""
          let reasoning = ""
          let usage = null
          let effectiveModel = streamModel

          try {
            for await (const ev of executeAeonChildStream(cred, {
              model: streamModel,
              effort,
              serviceTier: requestedServiceTier,
              modelContextWindow: s.maxContextWindow !== false ? MAX_MODEL_CONTEXT_WINDOW : null,
              inputItems: [{ text: { text: prompt } }],
              developerInstructions: body.systemPrompt ? String(body.systemPrompt) : undefined,
              reasoningSummary,
              warmPool,
              sessionManager,
              fetchImpl,
              signal: reqCtl.signal,
              onDebugEvent(env) {
                const notif = env?.result?.notification
                const kind = notif ? Object.keys(notif)[0] : Object.keys(env || {})[0] || "envelope"
                writeLine({
                  type: "raw_frame",
                  elapsedMs: Date.now() - t0,
                  kind,
                  preview: JSON.stringify(env).slice(0, 420),
                })
              },
            })) {
              if (ev.type === "thread_ready" && "appliedServiceTier" in ev) {
                appliedServiceTier = ev.appliedServiceTier
              } else if (ev.type === "text_delta") {
                if (ttft === null) ttft = Date.now() - t0
                text += ev.delta
              } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
                if (ttft === null) ttft = Date.now() - t0
                reasoning += ev.delta
              } else if (ev.type === "agent_message_completed" && !text && ev.text) {
                text = ev.text
              } else if (ev.type === "token_usage") {
                usage = ev.usage
              } else if (ev.type === "turn_completed") {
                usage = ev.usage || usage
                effectiveModel = ev.effectiveModel || effectiveModel
                if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
              }
              writeLine({ ...ev, elapsedMs: Date.now() - t0 })
            }
            const totalMs = Date.now() - t0
            const ttftMs = ttft ?? totalMs
            const outputTokens = Number(usage?.outputTokens || 0) || (text ? Math.max(1, Math.round(text.length / 3.5)) : 0)
            const genMs = Math.max(1, totalMs - ttftMs)
            const tokensPerSec = outputTokens > 0 && genMs > 0 ? Number((outputTokens / (genMs / 1000)).toFixed(1)) : null
            store.recordModelTest(model, {
              ok: true,
              latencyMs: totalMs,
              ttftMs,
              outputTokens,
              tokensPerSec,
              effort,
              text: text.slice(0, 80),
            })
            if (usage) store.recordUsage(effectiveModel, usage)
            writeLine({
              type: "summary",
              ok: true,
              model: effectiveModel,
              effort,
              serviceTier: appliedServiceTier || "default",
              ttftMs,
              latencyMs: totalMs,
              outputTokens,
              tokensPerSec,
              text,
              reasoning,
              usage,
            })
          } catch (err) {
            const totalMs = Date.now() - t0
            store.recordModelTest(model, { ok: false, error: err?.message || String(err), latencyMs: totalMs })
            writeLine({ type: "error", message: err?.message || String(err), elapsedMs: totalMs })
          } finally {
            if (!res.writableEnded) res.end()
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
      const orbitOn = resolveOrbitMode(typeof orbitMode === "boolean" ? orbitMode : store.get().orbitMode)
      if (method === "GET" && pathname === "/v1/dot/usage") {
        return sendJSON(res, 200, { transport: orbitOn ? "orbit" : "aeon_child", orbit: getOrbitStats() }, req)
      }

      if (method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
        const live = await listLiveModels(cred, { fetchImpl, signal: reqCtl.signal }).catch(() => [])
        if (live.length) store.syncModels(live)
        const s = store.get()
        const selected = s.models.filter((m) => m.selected)
        const list = selected.length ? selected : s.models.length ? s.models : [...DEFAULT_MODELS, ...DEFAULT_IMAGE_MODELS]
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
        (pathname === "/v1/images/generations" ||
          pathname === "/images/generations" ||
          pathname === "/v1/images/edits" ||
          pathname === "/images/edits")
      ) {
        const isEdit = pathname.endsWith("/images/edits")
        const rawBuf = await readReqBodyBuffer(req, 64 * 1024 * 1024)
        const contentType = String(req.headers["content-type"] || "")
        let imgReq
        try {
          imgReq = await parseImageRequestPayload({ contentType, rawBody: rawBuf, isEdit })
        } catch (err) {
          const info = classifyProtocolError("chat", err)
          return sendJSON(res, info.httpStatus, {
            error: {
              message: info.message,
              type: info.type,
              code: info.code,
              ...(info.param ? { param: info.param } : {}),
            },
          })
        }
        const s = store.get()
        const serviceTier = normalizeServiceTier(
          req.headers["x-codex-service-tier"],
          normalizeServiceTier(s.defaultServiceTier, null),
        )
        const backendModel = String(req.headers["x-codex-image-backend"] || "").trim()
        const imageRoute = String(req.headers["x-codex-image-route"] || "auto").trim()
        const webRes = await executeImageGenerationRequest(imgReq, cred, {
          sessionManager,
          fetchImpl,
          signal: reqCtl.signal,
          serviceTier,
          backendModel,
          imageRoute,
          onComplete({ model, usage }) {
            if (usage) store.recordUsage(model, usage)
          },
        })
        await pipeWebResponse(webRes, res, req)
        return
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
        if (orbitOn) {
          const fallback = typeof orbitLegacyFallback === "boolean" ? orbitLegacyFallback : Boolean(s.orbitLegacyFallback)
          const route = orbitRoute(proto, body, fallback)
          const useConfiguredEffort = parsed.explicitEffort || ["ultra", "persistent"].includes(s.defaultEffort)
          const directEffort = useConfiguredEffort ? parsed.effort : undefined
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
                body,
                orbitOptions: { effort: directEffort },
                root,
                signal: reqCtl.signal,
              }))
            await pipeWebResponse(orbitRes, res, req)
            return
          }
          if (route.text) {
            const textEffort = directEffort ?? clampEffortForModel(parsed.model, resolveOrbitEffort(orbitEffort ?? s.orbitEffort))
            const orbitRes = await diagnose("直连", parsed, "Orbit 文本", textEffort, reqCtl.signal,
              onComplete => executeOrbitRequest({
                protocol: proto, body, cred, client: orbitClient, signal: reqCtl.signal,
                effort: textEffort, onComplete,
              }))
            await pipeWebResponse(orbitRes, res, req)
            return
          }
          if (route.blocked) {
            const blocked = await diagnose("直连", parsed, "Orbit 拦截", null, reqCtl.signal,
              () => Response.json(route.blocked, { status: 400 }))
            await pipeWebResponse(blocked, res, req)
            return
          }
        }

        const webRes = await diagnose("直连", parsed, "Aeon", parsed.effort, reqCtl.signal,
          onComplete => executeProtocolRequest(parsed, cred, {
            warmPool: s.warmThreadPool !== false,
            sessionManager,
            fetchImpl,
            signal: reqCtl.signal,
            imageRoute: String(req.headers["x-codex-image-route"] || "auto").trim(),
            onComplete(result) {
              onComplete(result)
              const { model, usage } = result
              if (usage) store.recordUsage(model, usage)
            },
          }))
        await pipeWebResponse(webRes, res, req)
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
