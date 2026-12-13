// Verified against local OpenAI.Codex build 26.1201.5006.0 (Release 26.1201.41126)
// and live probes against https://codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.

export const PROVIDER_ID = "codex-aeon"
export const PROVIDER_NAME = "ChatGPT Dot"
export const DISPLAY_PREFIX = "ChatGPT Dot · "
export const LEGACY_DISPLAY_PREFIX = "Codex Aeon · "

export const ASB_BASE_URL = "https://codex-cloud-backend.chatgpt.com"
export const ASB_GRPC_URL = `${ASB_BASE_URL}/grpc`
export const CHATGPT_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// Verified in OpenAI.Codex 26.1201.5006.0 (codex-api/src/endpoint/images.rs) and live probes on 2026-12-09
// (HTTP 200 -> model: "gpt-image-2-codex", independent 24h quota pool x-codex-active-limit: "imagegen_premium").
export const CHATGPT_CODEX_IMAGES_GEN_URL = "https://chatgpt.com/backend-api/codex/images/generations"
export const CHATGPT_CODEX_IMAGES_EDIT_URL = "https://chatgpt.com/backend-api/codex/images/edits"

// Verified in codex.exe binary (app-server-client / login auth):
export const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"

export const DEFAULT_LOCAL_HOST = "127.0.0.1"
export const DEFAULT_LOCAL_PORT = 14326

export const CODEX_ORIGINATOR = "Codex Desktop"
export const CODEX_PRODUCT_SKU = "codex"
export const CODEX_USER_AGENT = "Codex Desktop/26.1201.41126 (Windows; x86_64)"

export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const RPC_METHODS = Object.freeze({
  LIST_MODELS: "/oaiproto.codex_app_server_backend.DiscoveryService/ListModels",
  READ_RATE_LIMITS: "/oaiproto.codex_app_server_backend.DiscoveryService/ReadAccountRateLimits",
  PREWARM: "/oaiproto.codex_app_server_backend.ThreadService/Prewarm",
  RESUME: "/oaiproto.codex_app_server_backend.ThreadService/Resume",
  ATTACH: "/oaiproto.codex_app_server_backend.ThreadService/Attach",
  ADD_USER_MESSAGE: "/oaiproto.codex_app_server_backend.ThreadService/AddUserMessage",
  RESPOND_SERVER_REQUEST: "/oaiproto.codex_app_server_backend.ThreadService/RespondServerRequest",
  INTERRUPT_TURN: "/oaiproto.codex_app_server_backend.ThreadService/InterruptTurn",
  READ_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ReadThread",
  READ_ADMISSION_POLICY: "/oaiproto.codex_app_server_backend.ThreadService/ReadThreadAdmissionPolicy",
  LIST_THREADS: "/oaiproto.codex_app_server_backend.ThreadService/ListThreads",
  ARCHIVE_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ArchiveThread",
})

export const BASE_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
export const VALID_EFFORTS = [...BASE_EFFORTS, "ultra", "persistent"]

export function modelEfforts(id, efforts) {
  if (id === "gpt-6.3-astra") return [...VALID_EFFORTS]
  const supported = efforts?.filter(value => BASE_EFFORTS.includes(value))
  return supported?.length ? supported : [...BASE_EFFORTS]
}

// Verified from OpenAI.Codex 26.1201.5006.0 (app-server-host.js & ASB protobuf schemas)
// and live probes on codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.
export const VALID_SERVICE_TIERS = ["fast", "flex", "ultrafast"]

// Verified live against codex-cloud-backend.chatgpt.com/grpc on 2026-12-09:
// Empty aeon_child turns consume ~11,200 cloud prompt tokens (cloud system prompt + built-in tools).
export const AEON_CLOUD_BASELINE_TOKENS = 12000
// Verified live on codex-cloud-backend.chatgpt.com/grpc (684,635 inputTokens TURN_STATUS_COMPLETED on gpt-6.2-astra)
// and in Codex Desktop webview.asar (workPreferences.tokenGroup: Math.min(modelContextWindow, max_context_window)).
export const MAX_MODEL_CONTEXT_WINDOW = 872000
// Conservative head+tail cap for a single tool output (~20K tokens) to prevent one giant output
// from exhausting the thread context window on its own.
export const MAX_TOOL_OUTPUT_CHARS = 80000

// Built-in Codex Cloud aeon_child tool and namespace names verified live on 2026-12-09.
// Client tools sharing these names are shadowed by the cloud sandbox (which fails with
// "No execution environment" under deferredEnvironment=true) unless aliased before Prewarm.
export const LOCAL_TOOL_ALIAS_PREFIX = "local__"
export const CLOUD_BUILTIN_TOOL_NAMES = new Set([
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "wait_for_environment",
  "clock__curr_time",
  "image_gen__imagegen",
  "message_user__request_user_input",
  "exec",
  "wait",
  "request_user_input_async",
  "send_message_to_user_async",
  "spawn_agent",
  "send_message",
  "wait_agent",
  "list_agents",
  "interrupt_agent",
  "followup_task",
  "shell",
  "shell_command",
  "local_shell",
  "update_plan",
  "request_user_input",
  "send_input",
  "close_agent",
  "resume_agent",
])
export const CLOUD_BUILTIN_NAMESPACES = new Set(["functions", "collaboration"])

// Verified live from DiscoveryService/ListModels + ~/.codex/models_cache.json on 2026-12-09 (exact 8 models).
// context = default context_window (Codex Cloud applies effective_context_window_percent=95%);
// maxContext = max_context_window ceiling (872,000 -> 828,400 effective when overridden via Prewarm config).
export const ORBIT_NATIVE_MODELS = Object.freeze([
  "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol",
  "gpt-6-sol", "gpt-6-luna", "gpt-6-astra", "gpt-5.6-luna",
])

export const DEFAULT_MODELS = Object.freeze([
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.3-Astra`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: [...VALID_EFFORTS],
    defaultEffort: "high",
    serviceTiers: ["fast"],
    family: "6.3",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.2-Sol`,
    context: 500000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.2-Astra`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    serviceTiers: ["fast"],
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    name: `${DISPLAY_PREFIX}GPT-6.1 Terra`,
    context: 500000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.1",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.1-Sol`,
    context: 500000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.1",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6-Sol",
    name: `${DISPLAY_PREFIX}GPT-6-Sol`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    name: `${DISPLAY_PREFIX}GPT-6-Luna`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    name: `${DISPLAY_PREFIX}GPT-6-Astra`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    name: `${DISPLAY_PREFIX}GPT-5.6-Luna`,
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    serviceTiers: ["fast"],
    family: "5.6",
    latest: true,
    image: true,
  },
])

export const DEFAULT_IMAGE_MODEL_ID = "gpt-image-2"
export const DEFAULT_IMAGE_BACKEND_MODEL = "gpt-6.2-sol"

// Image model aliases routed through direct /backend-api/codex/images/* (server returns model: "gpt-image-2-codex")
// with automatic fallback to DotCloud aeon_child native image_gen.
export const IMAGE_MODEL_ALIASES = Object.freeze([
  "gpt-image-2",
  "gpt-image-2-codex",
  "gpt-image-2.6",
  "gpt-image-2.5",
  "gpt-image-1.5",
  "gpt-image-1",
  "gpt-image-1-mini",
])

export const DEFAULT_IMAGE_MODELS = Object.freeze([
  {
    id: DEFAULT_IMAGE_MODEL_ID,
    displayName: "GPT Image 2",
    name: `${DISPLAY_PREFIX}GPT Image 2`,
    description: "Native Codex image generation & editing (gpt-image-2-codex direct + DotCloud aeon_child fallback, no OPENAI_API_KEY required).",
    context: 272000,
    maxContext: 872000,
    output: 128000,
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
    serviceTiers: [],
    family: "image",
    latest: true,
    image: true,
    imageOutput: true,
    backendModel: DEFAULT_IMAGE_BACKEND_MODEL,
  },
])

export function isImageGenerationModel(modelId) {
  const cleanId = stripProviderPrefix(modelId).toLowerCase()
  return (
    DEFAULT_IMAGE_MODELS.some((m) => m.id.toLowerCase() === cleanId) ||
    IMAGE_MODEL_ALIASES.includes(cleanId)
  )
}

export function resolveImageBackendModel(modelId) {
  const cleanId = stripProviderPrefix(modelId).toLowerCase()
  const hit = DEFAULT_IMAGE_MODELS.find((m) => m.id.toLowerCase() === cleanId)
  return hit?.backendModel || DEFAULT_IMAGE_BACKEND_MODEL
}

export const LEGACY_ICON_DATA_URI =
  "data:image/svg+xml;base64," +
  "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj4" +
  "8cmVjdCB4PSI0IiB5PSI0IiB3aWR0aD0iOTIiIGhlaWdodD0iOTIiIHJ4PSIyMiIgZmlsbD0iIzE0MTgyNCIvPg" +
  "o8cGF0aCBkPSJNNTAgMjBMNzcgMzVWNjVMNTAgODBMIDIzIDY1VjM1WiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjOThhOGMwIiBzdHJva2Utd2lkdGg9IjUiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8cGF0aCBkPSJNMjMgMzVMNTAgNTBMNzcgMzVNNTAgNTBWODAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzYwYTVmYSIgc3Ryb2tlLXdpZHRoPSI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8Y2lyY2xlIGN4PSI1MCIgY3k9IjUwIiByPSI2IiBmaWxsPSIjZmZmZmZmIi8+PC9zdmc+"

export const ICON_DATA_URI =
  "data:image/png;base64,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"

export function normalizeEffort(raw, fallback = "medium") {
  if (!raw || typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (VALID_EFFORTS.includes(v)) return v
  if (v === "minimal" || v === "none" || v === "min") return "low"
  if (v === "standard") return "medium"
  if (v === "extended") return "high"
  if (v === "extra_high" || v === "extra-high" || v === "extrahigh" || v === "very_high") return "xhigh"
  if (v === "maximum") return "max"
  return fallback
}

export function mapThinkingBudgetToEffort(budgetTokens) {
  const n = Number(budgetTokens || 0)
  if (!Number.isFinite(n) || n <= 0) return "high"
  if (n <= 4096) return "low"
  if (n <= 12000) return "medium"
  if (n <= 24000) return "high"
  if (n <= 48000) return "xhigh"
  return "max"
}

export function clampEffortForModel(modelId, effort) {
  const norm = normalizeEffort(effort, "medium")
  const cleanId = stripProviderPrefix(modelId)
  const hit = DEFAULT_MODELS.find((m) => m.id.toLowerCase() === cleanId.toLowerCase())
  if (!hit || !Array.isArray(hit.efforts) || hit.efforts.length === 0) return BASE_EFFORTS.includes(norm) ? norm : "max"
  if (hit.efforts.includes(norm)) return norm
  const targetIdx = VALID_EFFORTS.indexOf(norm)
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (hit.efforts.includes(VALID_EFFORTS[i])) return VALID_EFFORTS[i]
  }
  return hit.efforts[hit.efforts.length - 1]
}

export function normalizeServiceTier(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null) return null
  if (typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (!v) return fallback
  if (v === "default" || v === "standard" || v === "auto" || v === "none" || v === "off") return null
  if (v === "priority" || v === "fast") return "fast"
  if (v === "flex" || v === "ultrafast") return v
  return fallback
}

// Magpie host bridge (tiersOf / provider.listedFast / codexcat) recognizes "priority" (Fast 1.5x/2x)
// and "ultrafast", whereas Codex Cloud ASB wire format uses "fast".
export function toMagpieServiceTiers(rawTiers, fallback = ["priority"]) {
  if (rawTiers === undefined || rawTiers === null) {
    return Array.isArray(fallback) ? [...fallback] : []
  }
  if (!Array.isArray(rawTiers)) {
    return Array.isArray(fallback) ? [...fallback] : []
  }
  const out = []
  for (const item of rawTiers) {
    const rawId = typeof item === "string" ? item : typeof item?.id === "string" ? item.id : ""
    const norm = normalizeServiceTier(rawId, null)
    const mapped = norm === "fast" ? "priority" : norm === "ultrafast" ? "ultrafast" : ""
    if (mapped && !out.includes(mapped)) out.push(mapped)
  }
  return out
}

export function stripProviderPrefix(modelId) {
  if (!modelId || typeof modelId !== "string") return "gpt-6.2-sol"
  let m = modelId.trim()
  if (m.toLowerCase().startsWith(`${PROVIDER_ID}/`)) {
    m = m.slice(PROVIDER_ID.length + 1)
  }
  const prefix = [DISPLAY_PREFIX, LEGACY_DISPLAY_PREFIX].find((p) => m.startsWith(p))
  if (prefix) {
    const label = m.slice(prefix.length).trim()
    const hit = [...DEFAULT_MODELS, ...DEFAULT_IMAGE_MODELS].find(
      (x) => x.displayName.toLowerCase() === label.toLowerCase(),
    )
    if (hit) return hit.id
  }
  return m || "gpt-6.2-sol"
}

export function getModelContextWindow(modelId) {
  const cleanId = stripProviderPrefix(modelId).toLowerCase()
  const hit = DEFAULT_MODELS.find((m) => m.id.toLowerCase() === cleanId)
  return Number(hit?.context || 272000)
}

export function getMaxModelContextWindow(modelId) {
  const cleanId = stripProviderPrefix(modelId).toLowerCase()
  const hit = DEFAULT_MODELS.find((m) => m.id.toLowerCase() === cleanId)
  return Number(hit?.maxContext || MAX_MODEL_CONTEXT_WINDOW)
}

export function normalizeModelContextWindow(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null || raw === false || raw === 0) return null
  if (raw === true) return MAX_MODEL_CONTEXT_WINDOW
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase()
    if (!v) return fallback
    if (v === "default" || v === "standard" || v === "off" || v === "false" || v === "0" || v === "none") return null
    if (v === "max" || v === "872k" || v === "extended" || v === "true") return MAX_MODEL_CONTEXT_WINDOW
    const n = Number(v)
    if (Number.isFinite(n) && n >= 32000) {
      return Math.min(Math.floor(n), MAX_MODEL_CONTEXT_WINDOW)
    }
    return fallback
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return null
    if (raw >= 32000) return Math.min(Math.floor(raw), MAX_MODEL_CONTEXT_WINDOW)
  }
  return fallback
}
