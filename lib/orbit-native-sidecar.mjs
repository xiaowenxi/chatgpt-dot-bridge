import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { ORBIT_NATIVE_MODELS } from "./constants.mjs"
import { requestNeedsLegacy } from "./orbit-client.mjs"

export const ORBIT_NATIVE_MODEL = ORBIT_NATIVE_MODELS[0]
export const ORBIT_NATIVE_PORT = 14332

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, "..")
const SIDECAR_PATH = path.join(PLUGIN_ROOT, "experiments", "native-tools", "server.mjs")
const LOG_PATH = path.join(os.homedir(), "Library", "Logs", "magpie", "orbit-native-sidecar.log")

let starting = null
let child = null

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

async function healthy() {
  try {
    const response = await fetch(`http://127.0.0.1:${ORBIT_NATIVE_PORT}/health`, {
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok) return false
    const data = await response.json()
    return Array.isArray(data?.models) && ORBIT_NATIVE_MODELS.every(model => data.models.includes(model))
  } catch {
    return false
  }
}

async function startAndWait() {
  if (await healthy()) return
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true })
  const log = fs.openSync(LOG_PATH, "a")
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_spawn node=${nodeBinary()} path=${SIDECAR_PATH}\n`)
  child = spawn(nodeBinary(), [
    SIDECAR_PATH,
    "--root", "/tmp",
    "--port", String(ORBIT_NATIVE_PORT),
    "--log", LOG_PATH,
  ], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "ignore", log],
    detached: false,
  })
  fs.closeSync(log)
  child.unref()
  child.once("error", error => {
    try {
      fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_spawn_error ${error?.stack || error}\n`)
    } catch {}
    child = null
    starting = null
  })
  child.once("exit", (code, signal) => {
    try {
      fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} sidecar_exit code=${code} signal=${signal}\n`)
    } catch {}
    child = null
    starting = null
  })

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (await healthy()) return
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error(`Orbit 原生工具 sidecar 未启动，日志：${LOG_PATH}`)
}

export function ensureOrbitNativeSidecar() {
  if (!starting) {
    starting = startAndWait().catch(error => {
      starting = null
      throw error
    })
  }
  return starting
}

export function orbitImageUrl(part) {
  if (part?.type === "image") return typeof part.url === "string" ? part.url : ""
  if (!["input_image", "image_url"].includes(part?.type)) return ""
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  return typeof url === "string" ? url : ""
}

export function orbitNativeRequestInfo(body) {
  const model = String(body?.model || "").split("/").pop().trim().toLowerCase()
  const effort = body?.reasoning?.effort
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
    effort: ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : "medium",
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
  log = message => console.log(message),
}) {
  await ensureOrbitNativeSidecar()
  const { model, imageCount } = orbitNativeRequestInfo(body)
  const validEfforts = ["low", "medium", "high", "xhigh", "max"]
  const bodyEffort = typeof body?.reasoning?.effort === "string" ? body.reasoning.effort.trim().toLowerCase() : ""
  const optionEffort = typeof orbitOptions?.effort === "string" ? orbitOptions.effort.trim().toLowerCase() : ""
  const effectiveEffort = validEfforts.includes(bodyEffort)
    ? bodyEffort
    : validEfforts.includes(optionEffort)
      ? optionEffort
      : "medium"
  const serviceTier = orbitOptions?.serviceTier != null && String(orbitOptions.serviceTier).trim() !== ""
    ? String(orbitOptions.serviceTier).trim()
    : null
  const contextWindow = orbitOptions?.contextWindow != null && String(orbitOptions.contextWindow).trim() !== ""
    ? String(orbitOptions.contextWindow).trim()
    : null
  const headerEffort = optionEffort || null
  const requestId = body?.request_id || body?.client_metadata?.request_id || "native"
  log(
    `[orbit-native] transport=orbit_native request=${requestId} model=${model} `
    + `effort=${effectiveEffort} tier=${serviceTier ?? "default"} ctx=${contextWindow ?? "default"} root=${root} images=${imageCount}`,
  )
  const response = await fetch(`http://127.0.0.1:${ORBIT_NATIVE_PORT}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-orbit-root-b64": Buffer.from(root, "utf8").toString("base64url"),
      ...(serviceTier ? { "x-orbit-service-tier": serviceTier } : {}),
      ...(contextWindow ? { "x-orbit-context-window": contextWindow } : {}),
      ...(headerEffort ? { "x-orbit-effort": headerEffort } : {}),
    },
    body: JSON.stringify(body),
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
