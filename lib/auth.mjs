import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OAUTH_CLIENT_ID, OAUTH_TOKEN_URL } from "./constants.mjs"

export function defaultCodexAuthPath() {
  if (process.env.CODEX_AUTH_PATH?.trim()) {
    return path.resolve(process.env.CODEX_AUTH_PATH.trim())
  }
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex")
  return path.join(codexHome, "auth.json")
}

export function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
  } catch {
    return null
  }
}

export function sanitizeUpstreamAccountId(raw) {
  const v = String(raw || "").trim()
  if (!v) return ""
  if (v.includes("@") || /\s/.test(v)) return ""
  if (v === "codex-local" || v === "codex-imported") return ""
  return v
}

export function extractTokenMeta(accessToken, idToken, explicitAccountId = "") {
  const accessPayload = decodeJwtPayload(accessToken) || {}
  const idPayload = decodeJwtPayload(idToken) || {}
  const authClaim =
    accessPayload["https://api.openai.com/auth"] ||
    idPayload["https://api.openai.com/auth"] ||
    {}
  const profileClaim =
    accessPayload["https://api.openai.com/profile"] ||
    idPayload["https://api.openai.com/profile"] ||
    {}

  const jwtAccountId = sanitizeUpstreamAccountId(
    authClaim.chatgpt_account_id ||
      accessPayload.account_id ||
      idPayload.account_id ||
      "",
  )
  const accountId = jwtAccountId || sanitizeUpstreamAccountId(explicitAccountId)

  const email =
    profileClaim.email ||
    idPayload.email ||
    accessPayload.email ||
    ""

  const plan =
    authClaim.chatgpt_plan_type ||
    authClaim.plan_type ||
    ""

  const expSec = Number(accessPayload.exp)
  const expires = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0
  const userId = authClaim.chatgpt_user_id || authClaim.user_id || idPayload.sub || accessPayload.sub || ""
  const isFedramp = authClaim.chatgpt_account_is_fedramp === true

  return { accountId, email, plan, expires, userId, isFedramp }
}

export function parseCodexAuthText(rawText, sourceLabel = "auth.json") {
  let parsed
  try {
    parsed = JSON.parse(String(rawText || ""))
  } catch {
    throw new Error(`${sourceLabel} is not valid JSON`)
  }
  const tokens = parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : parsed
  const accessToken = String(tokens?.access_token || tokens?.access || "").trim()
  const refreshToken = String(tokens?.refresh_token || tokens?.refresh || "").trim()
  const idToken = String(tokens?.id_token || "").trim()
  const explicitAccountId = String(tokens?.account_id || parsed?.account_id || "").trim()

  if (!accessToken) {
    throw new Error(`${sourceLabel} does not contain tokens.access_token`)
  }

  const meta = extractTokenMeta(accessToken, idToken, explicitAccountId)
  return {
    accessToken,
    refreshToken,
    idToken,
    accountId: meta.accountId,
    email: meta.email,
    plan: meta.plan,
    expires: meta.expires,
    userId: meta.userId,
    isFedramp: meta.isFedramp,
    lastRefresh: parsed?.last_refresh || "",
    source: sourceLabel,
  }
}

// Read only when the user explicitly imports their Codex login; the result is stored as the
// plugin's own credential and the file is not consulted again.
export function readLocalCodexAuth(filePath = defaultCodexAuthPath()) {
  if (!fs.existsSync(filePath)) return null
  try {
    return parseCodexAuthText(fs.readFileSync(filePath, "utf8"), filePath)
  } catch {
    return null
  }
}

export async function refreshOAuthToken(refreshToken, fetchImpl = fetch, signal) {
  if (!refreshToken) {
    const err = new Error("No refresh token available")
    err.signIn = "expired"
    throw err
  }
  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }),
    signal,
  })
  const text = await res.text()
  let data = {}
  try {
    data = JSON.parse(text)
  } catch {}
  if (!res.ok) {
    const msg = data?.error_description || data?.error?.message || data?.error || `HTTP ${res.status}`
    const err = new Error(`OpenAI OAuth refresh failed: ${msg}`)
    if (res.status === 400 || res.status === 401 || /invalid_grant|revoked|expired/i.test(String(msg))) {
      err.signIn = "expired"
    }
    throw err
  }
  const accessToken = String(data.access_token || "").trim()
  const nextRefresh = String(data.refresh_token || refreshToken).trim()
  const idToken = String(data.id_token || "").trim()
  if (!accessToken) {
    throw new Error("OpenAI OAuth refresh returned no access_token")
  }
  const meta = extractTokenMeta(accessToken, idToken)
  const expires =
    meta.expires ||
    (Number.isFinite(Number(data.expires_in)) ? Date.now() + Number(data.expires_in) * 1000 : Date.now() + 3600 * 1000)

  return {
    accessToken,
    refreshToken: nextRefresh,
    idToken,
    accountId: meta.accountId,
    email: meta.email,
    plan: meta.plan,
    expires,
    userId: meta.userId,
    isFedramp: meta.isFedramp,
  }
}

const inflightRefresh = new Map() // refreshToken -> Promise<refreshed>
const recentRefreshed = new Map() // refreshToken -> { value, at }
const RECENT_REFRESH_TTL_MS = 15_000

async function refreshOAuthTokenOnce(refreshToken, fetchImpl = fetch, signal) {
  const cached = recentRefreshed.get(refreshToken)
  if (cached && Date.now() - cached.at < RECENT_REFRESH_TTL_MS) {
    return cached.value
  }
  const existing = inflightRefresh.get(refreshToken)
  if (existing) return existing

  const promise = refreshOAuthToken(refreshToken, fetchImpl, signal)
    .then((res) => {
      recentRefreshed.set(refreshToken, { value: res, at: Date.now() })
      if (recentRefreshed.size > 32) {
        const now = Date.now()
        for (const [k, v] of recentRefreshed.entries()) {
          if (now - v.at >= RECENT_REFRESH_TTL_MS) recentRefreshed.delete(k)
        }
      }
      return res
    })
    .finally(() => {
      if (inflightRefresh.get(refreshToken) === promise) {
        inflightRefresh.delete(refreshToken)
      }
    })
  inflightRefresh.set(refreshToken, promise)
  return promise
}

/**
 * Resolve a live upstream credential from the plugin's own stored sign-in only.
 * Imported Codex CLI logins never spend the owning app's rotating refresh_token.
 */
function storedCredential(storedAuth) {
  if (!storedAuth || !(storedAuth.access || storedAuth.key)) return null

  const md = storedAuth.metadata && typeof storedAuth.metadata === "object" ? storedAuth.metadata : {}
  const accessToken = String(storedAuth.access || storedAuth.key || "").trim()
  const borrowed = md.source === "codex-cli" || md.source === "magpie-codex" || md.source === "import"
  const refreshToken = borrowed ? "" : String(storedAuth.refresh || md.refreshToken || "").trim()
  const idToken = String(md.idToken || "").trim()
  const explicitAccountId = sanitizeUpstreamAccountId(md.accountId) || sanitizeUpstreamAccountId(storedAuth.accountId)
  const meta = extractTokenMeta(accessToken, idToken, explicitAccountId)
  const accountId = meta.accountId || explicitAccountId
  const userId = meta.userId || String(md.userId || "").trim()
  const isFedramp = meta.isFedramp === true || md.isFedramp === true
  const expires = Number(storedAuth.expires || 0) || meta.expires

  return {
    accessToken,
    refreshToken,
    idToken,
    accountId,
    email: meta.email || md.email || "",
    plan: meta.plan || md.plan || "",
    userId,
    isFedramp,
    expires,
    refreshed: false,
  }
}

async function refreshIfNeeded(cred, { fetchImpl = fetch, signal, forceRefresh = false } = {}) {
  if (!cred?.refreshToken) return cred
  const expiresSoon = cred.expires > 0 && cred.expires - Date.now() < 120_000
  if (!forceRefresh && !expiresSoon) return cred
  const refreshed = await refreshOAuthTokenOnce(cred.refreshToken, fetchImpl, signal)
  if ((cred.accountId && refreshed.accountId && refreshed.accountId !== cred.accountId)
    || (cred.userId && refreshed.userId && refreshed.userId !== cred.userId)) {
    throw Object.assign(new Error("刷新后的登录身份与原登录不符。请先核实工具是否已执行，再重新登录。"), {
      httpStatus: 401, signIn: "expired",
    })
  }
  return {
    ...refreshed,
    idToken: refreshed.idToken || cred.idToken,
    accountId: refreshed.accountId || cred.accountId,
    email: refreshed.email || cred.email,
    plan: refreshed.plan || cred.plan,
    userId: refreshed.userId || cred.userId,
    isFedramp: refreshed.isFedramp || cred.isFedramp,
    refreshed: true,
  }
}

export async function resolveUpstreamCredential(storedAuth, options) {
  return refreshIfNeeded(storedCredential(storedAuth), options)
}

function credentialFingerprint({ accessToken, refreshToken, accountId, userId }) {
  return createHash("sha256").update(JSON.stringify([accessToken, refreshToken, accountId, userId])).digest("hex")
}

// Each plugin or gateway owns one login. Only an OAuth exchange observed here
// can bind a replacement credential to a pending tool session.
export function createCredentialResolver() {
  let login
  return async function resolve(storedAuth, options) {
    const stored = storedCredential(storedAuth)
    if (!stored?.accessToken) {
      login = undefined
      return null
    }
    const fingerprint = credentialFingerprint(stored)
    if (login?.current !== fingerprint && login?.previous !== fingerprint) {
      login = { id: randomUUID(), current: fingerprint }
    }
    if (login.current === fingerprint) login.previous = undefined
    const active = login
    const cred = await refreshIfNeeded(stored, options)
    if (active !== login) return null
    if (cred.refreshed) {
      const next = credentialFingerprint(cred)
      // The host can sign out or change accounts during the OAuth request.
      if (options?.getAuth) {
        const latest = storedCredential(await options.getAuth())
        if (active !== login) return null
        const current = latest && credentialFingerprint(latest)
        if (current !== fingerprint && current !== next) {
          login = undefined
          return null
        }
      }
      // A concurrent request can still see the stored tokens before writeback.
      login.previous = fingerprint
      login.current = next
    }
    return { ...cred, loginId: login.id }
  }
}
