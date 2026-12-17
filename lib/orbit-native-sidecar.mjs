import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Agent } from "undici"

import { IMAGE_DISABLED_ERROR, isImageGenerationModel, ORBIT_NATIVE_MODELS, VALID_EFFORTS, clampEffortForModel } from "./constants.mjs"
import { logEffortDowngrade } from "./diagnostics.mjs"
import { nonTextInput } from "./orbit-client.mjs"
import { defaultOrbitWorkspaceRoot } from "./orbit-tools-bridge.mjs"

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
const logDir = process.platform === "win32" && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "magpie", "logs")
  : path.join(os.homedir(), "Library", "Logs", "magpie")
const LOG_PATH = path.join(logDir, "orbit-native-sidecar.log")

const startingByPort = new Map()
const childrenByPort = new Map()
// The ticket and request body must only reach our own child, even with HTTP_PROXY set.
const loopbackOptions = process.versions.bun ? { proxy: false } : { dispatcher: new Agent() }

function nodeBinary() {
  const windows = process.platform === "win32"
  const nodeName = windows ? "node.exe" : "node"
  const pathCandidates = (process.env.PATH || "").split(path.delimiter)
    .map(dir => dir.replace(/^"(.*)"$/, "$1"))
    .filter(dir => windows ? /^[a-z]:[\\/]/i.test(dir) : path.isAbsolute(dir))
    .map(dir => path.join(dir, nodeName))
  const candidates = [
    process.env.CHATGPT_DOT_NODE,
    !process.versions.bun && process.execPath,
    ...pathCandidates,
    windows && process.env.ProgramFiles && path.join(process.env.ProgramFiles, "nodejs", nodeName),
    !windows && "/opt/homebrew/bin/node",
    !windows && "/usr/local/bin/node",
    // The standalone Bun CLI can run the sidecar. Never relaunch a bundled desktop app.
    process.versions.bun && /^(?:magpie-)?bun(?:\.exe)?$/i.test(path.basename(process.execPath)) && process.execPath,
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  throw new Error("Orbit 工具服务需要 Node.js 22 或更高版本，请设置 CHATGPT_DOT_NODE 指向 Node.js 可执行文件")
}

async function healthy(port) {
  const child = childrenByPort.get(port)
  if (!child?.nativePort || child.killed) return false
  try {
    const response = await fetch(`http://127.0.0.1:${child.nativePort}/health`, {
      ...loopbackOptions, signal: AbortSignal.timeout(1000), redirect: "error",
    })
    const data = await response.json()
    return response.ok && data.pid === child.pid && ORBIT_NATIVE_MODELS.every(model => data.models.includes(model))
  } catch {
    return false
  }
}

// Only the child spawned by this process receives credentials. A short-lived,
// single-use ticket connects each HTTP request to its private pipe message.
function attachCredentialPipe(child, ready) {
  const pending = new Map()
  const messages = createInterface({ input: child.stdout })
  messages.once("line", line => {
    const bound = Number(line)
    if (!Number.isInteger(bound) || bound < 1 || bound > 65535) {
      ready.reject(new Error("Orbit 工具服务返回的端口无效"))
      return
    }
    child.nativePort = bound
    messages.on("line", ticket => pending.get(ticket)?.resolve())
    ready.resolve()
  })
  const fail = () => {
    for (const wait of pending.values()) wait.reject(new Error("Orbit 工具服务已断开"))
  }
  child.stdin.on("error", fail)
  messages.on("close", fail)
  child.on("error", fail)
  return async cred => {
    const ticket = randomUUID()
    const wait = Promise.withResolvers()
    pending.set(ticket, wait)
    const timeout = setTimeout(() => wait.reject(new Error("Orbit 工具服务登录超时")), 5000)
    try {
      const { accessToken, accountId, userId, loginId } = cred
      child.stdin.write(JSON.stringify({ ticket, accessToken, accountId, userId, loginId }) + "\n")
      await wait.promise
      return ticket
    } finally {
      clearTimeout(timeout)
      pending.delete(ticket)
    }
  }
}

async function startAndWait(port) {
  if (await healthy(port)) return
  const previous = childrenByPort.get(port)
  if (previous && !previous.killed) previous.kill()
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true })
  const log = fs.openSync(LOG_PATH, "a")
  let child
  try {
    child = spawn(nodeBinary(), [
      SIDECAR_PATH, "--managed", "--root", defaultOrbitWorkspaceRoot(), "--port", String(port), "--log", LOG_PATH,
    ], {
      cwd: PLUGIN_ROOT,
      windowsHide: true,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", log],
    })
  } finally {
    fs.closeSync(log)
  }
  childrenByPort.set(port, child)
  const ready = Promise.withResolvers()
  const timeout = setTimeout(() => ready.reject(new Error(`Orbit 工具服务启动超时，日志：${LOG_PATH}`)), 8000)
  const onClose = () => {
    if (childrenByPort.get(port) === child) {
      childrenByPort.delete(port)
      startingByPort.delete(port)
    }
    ready.reject(new Error(`Orbit 工具服务启动失败，日志：${LOG_PATH}`))
  }
  child.once("error", onClose)
  child.once("exit", onClose)
  child.issueTicket = attachCredentialPipe(child, ready)
  try {
    await ready.promise
    child.unref()
    child.stdin.unref?.()
    child.stdout.unref?.()
  } catch (error) {
    child.kill()
    throw error
  } finally {
    clearTimeout(timeout)
  }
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

export function nativeEffortDetails(body, headerEffort) {
  const bodyEffort = String(body?.reasoning?.effort ?? "").trim().toLowerCase()
  const fallback = String(headerEffort ?? "").trim().toLowerCase()
  const fromBody = VALID_EFFORTS.includes(bodyEffort)
  const effort = fromBody ? bodyEffort : fallback
  const requested = VALID_EFFORTS.includes(effort) ? effort : "medium"
  return { requested, effective: clampEffortForModel(body?.model, requested), fromBody }
}

export function resolveNativeEffort(body, headerEffort) {
  return nativeEffortDetails(body, headerEffort).effective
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
  const hasOutputs = Array.isArray(body?.input) && body.input.some(item =>
    item?.type === "function_call_output" || item?.type === "custom_tool_call_output")
  const continuation = hasOutputs || String(body?.previous_response_id || "").trim().startsWith("resp_orbit_tool_")
  return {
    enabled: ORBIT_NATIVE_MODELS.includes(model) && (tools.length > 0 || imageCount > 0 || continuation),
    continuation,
    model,
    effort: resolveNativeEffort(body),
    hasTools: tools.length > 0,
    imageCount,
  }
}

export function unsupportedOutputFormat(body) {
  const format = [body?.text?.format, body?.response_format, body?.output_config?.format, body?.output_format]
    .find(value => ["json_schema", "json_object"].includes(value?.type))
  if (!format) return null
  return {
    type: "invalid_request_error", code: "unsupported_response_format",
    message: `Orbit 暂不支持 ${format.type} 结构化输出。请使用普通文本格式。`,
  }
}

export function orbitRoute(protocol, body, schemaError) {
  const info = orbitNativeRequestInfo(body)
  const block = error => ({
    blocked: protocol === "anthropic" ? { type: "error", error } : { error },
  })
  if (isImageGenerationModel(info.model)) return block(IMAGE_DISABLED_ERROR)
  if (schemaError?.message) return block(schemaError)
  const formatError = unsupportedOutputFormat(body)
  if (formatError) return block(formatError)
  const reason = nonTextInput(protocol, body) || (info.hasTools || info.continuation ? "tools" : "")
  if (reason === "images" && protocol === "responses" && !info.imageCount) {
    return block({ type: "invalid_request_error", message: "请用 input_image.image_url 提供图片，暂不支持 file_id。" })
  }
  if (protocol === "responses" && info.enabled && reason !== "files") {
    return { native: true }
  }
  if (!reason) return { text: true }
  const details = `protocol=${protocol} model=${info.model || "(empty)"} reason=${reason}`
  const hint = reason === "files" ? "请先提取文件中的文字。" : "工具和读图请使用 Responses 接口和支持的 Dot 模型。"
  return block({ type: "invalid_request_error", message: `Orbit 不支持此请求（${details}）。${hint}` })
}

async function connectToSidecar(cred, port, signal) {
  if (!cred?.accessToken || (cred.expires > 0 && cred.expires <= Date.now())) {
    throw Object.assign(new Error("请重新登录当前 ChatGPT Dot 账号"), { httpStatus: 401 })
  }
  signal?.throwIfAborted()
  const requestedPort = resolveOrbitNativePort(port)
  await ensureOrbitNativeSidecar({ port: requestedPort })
  const child = childrenByPort.get(requestedPort)
  if (!child?.nativePort) throw new Error("Orbit 工具服务已断开")
  signal?.throwIfAborted()
  const targetPort = child.nativePort
  const ticket = await child.issueTicket(cred)
  return { targetPort, ticket }
}

export async function executeOrbitNativeResponse({
  connect = connectToSidecar,
  body,
  threadId,
  sessionId,
  root,
  signal,
  cred,
  orbitOptions = {},
  port = resolveOrbitNativePort(),
  log = message => console.log(message),
}) {
  const { targetPort, ticket } = await connect(cred, port, signal)
  const { model, imageCount } = orbitNativeRequestInfo(body)
  const { requested, effective: effectiveEffort, fromBody } = nativeEffortDetails(body, orbitOptions.effort)
  const downgraded = requested !== effectiveEffort
  const serviceTier = orbitOptions?.serviceTier != null && String(orbitOptions.serviceTier).trim() !== ""
    ? String(orbitOptions.serviceTier).trim()
    : null
  const contextWindow = orbitOptions?.contextWindow != null && String(orbitOptions.contextWindow).trim() !== ""
    ? String(orbitOptions.contextWindow).trim()
    : null
  const headerEffort = orbitOptions.effort ? effectiveEffort : null
  const outgoing = fromBody && downgraded
    ? { ...body, reasoning: { ...body.reasoning, effort: effectiveEffort } }
    : body
  const requestId = body?.request_id || body?.client_metadata?.request_id || "native"
  log(
    `[orbit-native] transport=orbit_native request=${requestId} model=${model} `
    + `effort=${effectiveEffort} tier=${serviceTier ?? "default"} ctx=${contextWindow ?? "default"} port=${targetPort} root=${root} images=${imageCount}`
    + (downgraded ? ` effort_requested=${requested}` : ""),
  )
  logEffortDowngrade("orbit-native", model, requested, effectiveEffort, log)
  const response = await fetch(`http://127.0.0.1:${targetPort}/v1/responses`, {
    ...loopbackOptions,
    method: "POST",
    redirect: "error",
    headers: {
      "x-orbit-ticket": ticket,
      "Content-Type": "application/json",
      "x-orbit-root-b64": Buffer.from(root, "utf8").toString("base64url"),
      ...(threadId ? { "thread-id": threadId } : {}),
      ...(sessionId ? { "session-id": sessionId } : {}),
      ...(serviceTier ? { "x-orbit-service-tier": serviceTier } : {}),
      ...(contextWindow ? { "x-orbit-context-window": contextWindow } : {}),
      ...(headerEffort ? { "x-orbit-effort": headerEffort } : {}),
    },
    body: JSON.stringify(outgoing),
    signal,
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const message = payload?.error?.message || `Orbit 工具服务返回 HTTP ${response.status}`
    throw Object.assign(new Error(message), {
      httpStatus: response.status,
      errorCode: payload?.error?.code,
    })
  }
  return response
}
