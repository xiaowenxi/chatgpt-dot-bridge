import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { ORBIT_NATIVE_MODELS, BASE_EFFORTS, VALID_EFFORTS, clampEffortForModel } from "./constants.mjs"
import { requestNeedsLegacy } from "./orbit-client.mjs"

export const ORBIT_NATIVE_MODEL = ORBIT_NATIVE_MODELS[0]
export const DEFAULT_ORBIT_NATIVE_PORT = 14332

export function resolveOrbitNativePort(value = process.env.CHATGPT_DOT_ORBIT_NATIVE_PORT) {
  const text = String(value ?? "").trim()
  if (!/^\d+$/.test(text)) return DEFAULT_ORBIT_NATIVE_PORT
  const parsed = Number.parseInt(text, 10)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
    ? parsed
    : DEFAULT_ORBIT_NATIVE_PORT
}

export const ORBIT_NATIVE_PORT = resolveOrbitNativePort()

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, "..")
export const SIDECAR_PATH = path.join(HERE, "orbit-native-server.mjs")
const LOG_PATH = path.join(os.homedir(), "Library", "Logs", "magpie", "orbit-native-sidecar.log")

const startingByPort = new Map()
const childrenByPort = new Map()

function nodeBinary() {
  const candidates = [
    process.env.CHATGPT_DOT_NODE,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    process.execPath,
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return "node"
}

async function healthy(port = resolveOrbitNativePort()) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok) return false
    const data = await response.json()
    return Array.isArray(data?.models) && ORBIT_NATIVE_MODELS.every(model => data.models.includes(model))
  } catch {
    return false
  }
}

async function startAndWait(port = resolveOrbitNativePort()) {
  if (await healthy(port)) return
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true })
  const log = fs.openSync(LOG_PATH, "a")
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_spawn node=${nodeBinary()} port=${port} path=${SIDECAR_PATH}\n`)
  const child = spawn(nodeBinary(), [
    SIDECAR_PATH,
    "--root", "/tmp",
    "--port", String(port),
    "--log", LOG_PATH,
  ], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "ignore", log],
    detached: false,
  })
  fs.closeSync(log)
  childrenByPort.set(port, child)
  child.unref()
  child.once("error", error => {
    try {
      fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_spawn_error port=${port} ${error?.stack || error}\n`)
    } catch {}
    if (childrenByPort.get(port) === child) childrenByPort.delete(port)
    startingByPort.delete(port)
  })
  child.once("exit", (code, signal) => {
    try {
      fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_exit port=${port} code=${code} signal=${signal}\n`)
    } catch {}
    if (childrenByPort.get(port) === child) childrenByPort.delete(port)
    startingByPort.delete(port)
  })

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (await healthy(port)) return
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error(`Orbit 原生工具 sidecar 未启动（端口 ${port}），日志：${LOG_PATH}`)
}

// A settled start is re-verified on every call: the sidecar may have exited
// (killed, crashed, or spawned by an earlier hot-reloaded module instance that
// no longer tracks it). Without this check a cached resolved promise would
// return forever and every request would fail with ECONNREFUSED.
export async function ensureOrbitNativeSidecar({ port = resolveOrbitNativePort() } = {}, { isHealthy = healthy, start = startAndWait } = {}) {
  const targetPort = resolveOrbitNativePort(port)
  const cached = startingByPort.get(targetPort)
  if (cached) {
    if (!cached.settled) return cached.promise
    if (await isHealthy(targetPort)) return
    if (startingByPort.get(targetPort) === cached) startingByPort.delete(targetPort)
    try {
      fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_unhealthy port=${targetPort} respawning\n`)
    } catch {}
  }
  const current = startingByPort.get(targetPort)
  if (current) return current.settled ? undefined : current.promise
  const entry = { settled: false, promise: null }
  entry.promise = start(targetPort).then(
    () => { entry.settled = true },
    error => {
      if (startingByPort.get(targetPort) === entry) startingByPort.delete(targetPort)
      throw error
    },
  )
  startingByPort.set(targetPort, entry)
  return entry.promise
}

export function resetOrbitNativeSidecarState() {
  startingByPort.clear()
  childrenByPort.clear()
}

export function stopOrbitNativeSidecar(port = null) {
  const ports = port == null ? [...childrenByPort.keys()] : [resolveOrbitNativePort(port)]
  let stopped = 0
  for (const targetPort of ports) {
    const proc = childrenByPort.get(targetPort)
    childrenByPort.delete(targetPort)
    startingByPort.delete(targetPort)
    if (proc && !proc.killed) {
      try {
        proc.kill("SIGTERM")
        stopped += 1
      } catch {}
    }
  }
  return stopped
}

export function orbitImageUrl(part) {
  if (part?.type === "image") return typeof part.url === "string" ? part.url : ""
  if (!["input_image", "image_url"].includes(part?.type)) return ""
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  return typeof url === "string" ? url : ""
}

export function resolveNativeEffort(body, headerEffort) {
  const requested = String(body?.reasoning?.effort ?? "").trim().toLowerCase()
  const fallback = String(headerEffort ?? "").trim().toLowerCase()
  const effort = VALID_EFFORTS.includes(requested) ? requested : fallback
  if (!VALID_EFFORTS.includes(effort)) return "medium"
  if (BASE_EFFORTS.includes(effort)) return effort
  if (process.env.CHATGPT_DOT_ORBIT_EXTENDED_EFFORT !== "1") return "max"
  return clampEffortForModel(body?.model || "", effort)
}

export function orbitNativeRequestInfo(body) {
  const model = String(body?.model || "").split("/").pop().trim().toLowerCase()
  const imageCount = Array.isArray(body?.input)
    ? body.input.reduce((count, item) => count + Number(Boolean(orbitImageUrl(item)))
      + (Array.isArray(item?.content) ? item.content.filter(orbitImageUrl).length : 0), 0)
    : 0
  const tools = [
    ...(Array.isArray(body?.tools) ? body.tools : []),
    ...(Array.isArray(body?.input)
      ? body.input.flatMap(item => item?.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : [])
      : []),
  ]
  return {
    enabled: ORBIT_NATIVE_MODELS.includes(model) && (tools.length > 0 || imageCount > 0),
    model,
    effort: resolveNativeEffort(body),
    hasTools: tools.length > 0,
    imageCount,
  }
}

export function orbitRoute(protocol, body, fallback) {
  const info = orbitNativeRequestInfo(body)
  if (protocol === "responses" && info.enabled) return { native: true }
  const reason = requestNeedsLegacy(protocol, body) || (protocol === "responses" && info.hasTools ? "tools" : "")
  if (!reason) return { text: true }
  const details = `protocol=${protocol} model=${info.model || "(empty)"} reason=${reason}`
  console.log(`[orbit] ${fallback ? "legacy_fallback" : "legacy_blocked"} ${details}`)
  if (fallback) return {}
  const message = `Orbit 不支持此请求（${details}）。可在插件选项开启 orbit_legacy_fallback（消耗 Codex 额度）。`
  const error = { type: "invalid_request_error", message }
  return { blocked: protocol === "anthropic" ? { type: "error", error } : { error } }
}

export async function executeOrbitNativeResponse({
  body,
  root,
  signal,
  orbitOptions = {},
  port = resolveOrbitNativePort(),
  log = message => console.log(message),
}) {
  const targetPort = resolveOrbitNativePort(port)
  await ensureOrbitNativeSidecar({ port: targetPort })
  const { model, imageCount } = orbitNativeRequestInfo(body)
  const effectiveEffort = resolveNativeEffort(body, orbitOptions.effort)
  const serviceTier = orbitOptions?.serviceTier != null && String(orbitOptions.serviceTier).trim() !== ""
    ? String(orbitOptions.serviceTier).trim()
    : null
  const contextWindow = orbitOptions?.contextWindow != null && String(orbitOptions.contextWindow).trim() !== ""
    ? String(orbitOptions.contextWindow).trim()
    : null
  const headerEffort = orbitOptions.effort ? effectiveEffort : null
  const requested = String(body?.reasoning?.effort ?? "").trim().toLowerCase()
  const outgoing = VALID_EFFORTS.includes(requested) && requested !== effectiveEffort
    ? { ...body, reasoning: { ...body.reasoning, effort: effectiveEffort } }
    : body
  const requestId = body?.request_id || body?.client_metadata?.request_id || "native"
  log(
    `[orbit-native] transport=orbit_native request=${requestId} model=${model} `
    + `effort=${effectiveEffort} tier=${serviceTier ?? "default"} ctx=${contextWindow ?? "default"} port=${targetPort} root=${root} images=${imageCount}`,
  )
  const response = await fetch(`http://127.0.0.1:${targetPort}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-orbit-root-b64": Buffer.from(root, "utf8").toString("base64url"),
      ...(serviceTier ? { "x-orbit-service-tier": serviceTier } : {}),
      ...(contextWindow ? { "x-orbit-context-window": contextWindow } : {}),
      ...(headerEffort ? { "x-orbit-effort": headerEffort } : {}),
    },
    body: JSON.stringify(outgoing),
    signal,
  })
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw Object.assign(new Error(`Orbit 原生工具 sidecar 返回 ${response.status}: ${text.slice(0, 500)}`), {
      httpStatus: response.status,
    })
  }
  return response
}
