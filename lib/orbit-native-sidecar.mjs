import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const ORBIT_NATIVE_MODEL = "gpt-6.3-astra"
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
    return data?.model === ORBIT_NATIVE_MODEL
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

function imageInputs(body) {
  const input = body?.input
  const images = []
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object") continue
      if (item.type === "input_image" && typeof item.image_url === "string") images.push(item.image_url)
      if (!Array.isArray(item.content)) continue
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue
        if (part.type === "input_image" && typeof part.image_url === "string") images.push(part.image_url)
        if (part.type === "image_url") {
          images.push(typeof part.image_url === "string" ? part.image_url : part.image_url?.url)
        }
      }
    }
  }
  return images.filter(Boolean)
}

export function orbitNativeRequestInfo(body) {
  const model = String(body?.model || "").split("/").pop().trim().toLowerCase()
  const tools = [
    ...(Array.isArray(body?.tools) ? body.tools : []),
    ...(Array.isArray(body?.input)
      ? body.input.flatMap(item => item?.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : [])
      : []),
  ]
  return {
    enabled: model === ORBIT_NATIVE_MODEL && (tools.length > 0 || imageInputs(body).length > 0),
    hasTools: tools.length > 0,
    imageCount: imageInputs(body).length,
  }
}

export async function executeOrbitNativeResponse({
  body,
  root,
  signal,
  log = message => console.log(message),
}) {
  await ensureOrbitNativeSidecar()
  const requestId = body?.request_id || body?.client_metadata?.request_id || "native"
  log(
    `[orbit-native] transport=orbit_native request=${requestId} model=${ORBIT_NATIVE_MODEL} `
    + `effort=medium root=${root} images=${imageInputs(body).length}`,
  )
  const response = await fetch(`http://127.0.0.1:${ORBIT_NATIVE_PORT}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-orbit-root-b64": Buffer.from(root, "utf8").toString("base64url"),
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
