import { randomUUID } from "node:crypto"
import { mkdirSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { OrbitClient, requestToPrompt } from "./orbit-client.mjs"
import { ToolHost, buildDeveloperInstructions } from "./tool-host.mjs"

export const ORBIT_TOOLS_MODEL = "gpt-6.3-astra"
export const ORBIT_TOOLS_EFFORT = "medium"

function normalizeModel(model) {
  return String(model || "").split("/").pop().trim().toLowerCase()
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(part => part && ["text", "input_text", "output_text"].includes(part.type))
    .map(part => part.text ?? "")
    .join("")
}

function requestText(body) {
  const pieces = [contentText(body?.instructions)]
  const input = body?.input
  if (typeof input === "string") pieces.push(input)
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object") continue
      pieces.push(contentText(item.content))
      if (typeof item.text === "string") pieces.push(item.text)
    }
  }
  return pieces.filter(Boolean).join("\n")
}

export function requestedOrbitToolNames(body) {
  const tools = []
  if (Array.isArray(body?.tools)) tools.push(...body.tools)
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type === "additional_tools" && Array.isArray(item.tools)) tools.push(...item.tools)
    }
  }
  const names = tools.map(tool => tool?.name || tool?.function?.name).filter(name => typeof name === "string" && name)
  return [...new Set(names)]
}

export function isOrbitToolsRequest(body) {
  if (normalizeModel(body?.model) !== ORBIT_TOOLS_MODEL) return false
  return requestedOrbitToolNames(body).length > 0
}

function directoryRoot(value) {
  if (typeof value !== "string" || !path.isAbsolute(value.trim())) return null
  const root = realpathSync(value.trim())
  if (root === path.parse(root).root || root === realpathSync(os.homedir())) return null
  if (!statSync(root).isDirectory()) return null
  return root
}

export function defaultOrbitWorkspaceRoot() {
  const override = process.env.CHATGPT_DOT_ORBIT_DEFAULT_ROOT?.trim()
  const target =
    override ||
    (process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "chatgpt-dot-bridge", "orbit-workspace")
      : path.join(os.homedir(), ".local", "share", "chatgpt-dot-bridge", "orbit-workspace"))
  mkdirSync(target, { recursive: true, mode: 0o700 })
  return realpathSync(target)
}

export function labelledWorkingDirectory(text) {
  return text.match(/(?:cwd|working[_ ]directory|workdir)\s*[:=]\s*["']?((?:\/|[a-z]:[\\/]|\\\\)[^"'\r\n<]*)/i)?.[1]
}

export function resolveOrbitToolsRoot(body, configuredRoot) {
  const direct = [
    body?.cwd,
    body?.working_directory,
    body?.metadata?.cwd,
    body?.metadata?.working_directory,
    body?.client_metadata?.cwd,
    body?.environment?.cwd,
  ]
  const text = requestText(body)
  const tagged = text.match(/<cwd>\s*([^<\n]+)\s*<\/cwd>/i)?.[1]
  let labelled = labelledWorkingDirectory(text)
  // Free-form prompt text must not trigger Windows authentication to an arbitrary file server.
  if (process.platform === "win32" && /^[\\/]{2}/.test(labelled) &&
      !/^\\\\(?:wsl\.localhost|wsl\$)\\/i.test(labelled) && labelled !== configuredRoot) {
    labelled = undefined
  }
  for (const candidate of [...direct, tagged, labelled, configuredRoot]) {
    try {
      const root = directoryRoot(candidate)
      if (root) return root
    } catch {}
  }
  const error = new Error(
    "Orbit 工具通道需要工作目录：请求里没有可用的 <cwd>，插件也没有配置显式 root。",
  )
  error.httpStatus = 400
  throw error
}

function responseBody(text, model) {
  const created = Math.floor(Date.now() / 1000)
  return {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: created,
    status: "completed",
    model,
    output: [{
      type: "message",
      id: `msg_${randomUUID()}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    output_text: text,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
}

function streamResponse(text, model) {
  const response = responseBody(text, model)
  const itemId = response.output[0].id
  const location = { item_id: itemId, output_index: 0, content_index: 0 }
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      const event = (type, fields) => {
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`))
      }
      event("response.created", {
        response: { ...response, status: "in_progress", output: [] },
      })
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: itemId, status: "in_progress", role: "assistant", content: [] },
      })
      event("response.content_part.added", {
        ...location,
        part: { type: "output_text", text: "", annotations: [] },
      })
      event("response.output_text.delta", { ...location, delta: text })
      event("response.output_text.done", { ...location, text })
      event("response.content_part.done", {
        ...location,
        part: { type: "output_text", text, annotations: [] },
      })
      event("response.output_item.done", { output_index: 0, item: response.output[0] })
      event("response.completed", { response })
      controller.close()
    },
  })
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
}

export async function executeOrbitToolsResponse({
  body,
  cred,
  root,
  signal,
  log = message => console.log(message),
}) {
  const requestId = randomUUID()
  const model = ORBIT_TOOLS_MODEL
  const host = new ToolHost(root, { allowCommand: true, maxRewriteLines: 300 })
  const supported = new Set(host.specs.map(spec => spec.name))
  const requested = requestedOrbitToolNames(body)
  const unsupported = requested.filter(name => !supported.has(name))
  const prompt = requestToPrompt("responses", body).trim()
  if (!prompt) {
    const error = new Error("Orbit 工具请求的内容为空")
    error.httpStatus = 400
    throw error
  }

  const calls = []
  const client = new OrbitClient(cred, {
    effort: ORBIT_TOOLS_EFFORT,
    cwd: root,
    dynamicTools: host.specs,
    developerInstructions: [
      buildDeveloperInstructions(root, { allowCommand: true, maxRewriteLines: 300 }),
      "必须实际调用工具完成文件修改或命令执行，不要只描述。",
    ].join("\n\n"),
    toolExecutor: (name, args) => host.execute(name, args),
    onToolCall(call) {
      calls.push(call)
      log(`[orbit-tools] request=${requestId} tool=${call.tool} ok=${call.result?.success === true}`)
    },
  })

  try {
    log(
      `[orbit-tools] transport=orbit_tools request=${requestId} model=${model} effort=${ORBIT_TOOLS_EFFORT} `
      + `root=${root} tools=${[...supported].join(",")} unsupported=${unsupported.join(",") || "none"}`,
    )
    const { text } = await client.chat({ model, prompt, signal })
    log(`[orbit-tools] completed request=${requestId} tool_calls=${calls.length} text_chars=${text.length}`)
    if (body?.stream === true) return streamResponse(text, model)
    return Response.json(responseBody(text, model))
  } finally {
    client.close()
  }
}
