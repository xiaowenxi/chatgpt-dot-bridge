import { diagnose } from "./lib/diagnostics.mjs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  DEFAULT_IMAGE_MODELS,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  ICON_DATA_URI,
  MAX_MODEL_CONTEXT_WINDOW,
  NPM_ANTHROPIC,
  NPM_CHAT,
  NPM_RESPONSES,
  PROVIDER_ID,
  PROVIDER_NAME,
  isImageGenerationModel,
  normalizeEffort,
  normalizeServiceTier,
  toMagpieServiceTiers,
} from "./lib/constants.mjs"
import {
  defaultCodexAuthPath,
  extractTokenMeta,
  parseCodexAuthText,
  readLocalCodexAuth,
  refreshOAuthToken,
  resolveUpstreamCredential,
} from "./lib/auth.mjs"
import {
  listLiveModels,
  readAccountRateLimits,
} from "./lib/aeon-client.mjs"
import { executeOrbitRequest, resolveOrbitEffort, resolveOrbitMode } from "./lib/orbit-client.mjs"
import { defaultOrbitWorkspaceRoot, resolveOrbitToolsRoot } from "./lib/orbit-tools-bridge.mjs"
import {
  executeOrbitNativeResponse,
  resolveNativeEffort,
  orbitRoute,
} from "./lib/orbit-native-sidecar.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  executeImageGenerationRequest,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseImageRequestPayload,
  parseResponsesRequest,
} from "./lib/translator.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")
const VIRTUAL_BASE_URL = "https://codex-cloud-backend.chatgpt.com/v1"
const HERE = path.dirname(fileURLToPath(import.meta.url))

let localServerPromise = null
let localServiceRef = null

function ensureLocalService(port) {
  if (!localServerPromise) {
    localServerPromise = import(pathToFileURL(path.join(HERE, "server.mjs")).href)
      .then((m) =>
        m.startServer({
          port,
          silentOnBusy: true,
          retryOnBusy: true,
          releaseOnStdinEnd: Boolean(process.versions?.bun || process.env.MAGPIE_PLUGIN_HOST),
          orbitToolsRoot: process.env.CHATGPT_DOT_ORBIT_ROOT,
        }),
      )
      .then((svc) => {
        localServiceRef = svc
        return svc
      })
      .catch((err) => {
        localServerPromise = null
        console.error("[codex-aeon] failed to start local gateway:", err?.message || err)
        return null
      })
  } else if (localServiceRef && !localServiceRef.listening) {
    localServiceRef.ensureListening?.()
  }
  return localServerPromise
}

function nudgeLocalService() {
  if (localServiceRef && !localServiceRef.listening) {
    localServiceRef.ensureListening?.()
  }
}

async function stopLocalService() {
  const pending = localServerPromise
  localServerPromise = null
  localServiceRef = null
  const svc = await pending?.catch(() => null)
  try {
    svc?.stop?.()
  } catch {}
}

let gatewayWatch = null

function gatewayWanted(magpie, pluginOptions) {
  if (pluginOptions?.localProxy === true || pluginOptions?.local_proxy === true) return true
  try {
    return magpie?.option?.(PROVIDER_ID, "local_proxy") === true
  } catch {
    return false
  }
}

// The local_proxy switch is read live: magpie never re-runs the plugin factory on a toggle, and
// reports every option as false until the plugin's hooks are registered, so the gateway starts
// once the switch reads true and stops only after it was seen on and then turned off.
function watchLocalService(magpie, port, pluginOptions) {
  let seenOn = false
  const tick = async () => {
    if (gatewayWanted(magpie, pluginOptions)) {
      seenOn = true
      await ensureLocalService(port)
    } else if (seenOn && localServerPromise) {
      await stopLocalService()
    }
  }
  if (gatewayWatch) clearInterval(gatewayWatch)
  gatewayWatch = setInterval(() => tick().catch(() => {}), 2000)
  gatewayWatch.unref?.()
  return tick().catch(() => {})
}

function readHeaderValue(init, input, name) {
  const lower = name.toLowerCase()
  const hdrs = init?.headers
  if (hdrs) {
    if (typeof hdrs.get === "function") {
      const v = hdrs.get(name)
      if (v != null) return v
    } else if (Array.isArray(hdrs)) {
      const hit = hdrs.find(([k]) => String(k).toLowerCase() === lower)
      if (hit) return String(hit[1])
    } else if (typeof hdrs === "object") {
      for (const [k, v] of Object.entries(hdrs)) {
        if (k.toLowerCase() === lower && v != null) return String(v)
      }
    }
  }
  if (input instanceof Request) {
    const v = input.headers.get(name)
    if (v != null) return v
  }
  return undefined
}

function mergeWithImageModels(models) {
  const out = [...(Array.isArray(models) ? models : [])]
  const seen = new Set(out.map((m) => String(m?.id || "").toLowerCase()))
  for (const im of DEFAULT_IMAGE_MODELS) {
    if (!seen.has(im.id.toLowerCase())) {
      out.push(im)
    }
  }
  return out
}

function toConfigModel(m, { maxContextWindow = true } = {}) {
  if (m.imageOutput || isImageGenerationModel(m.id)) {
    return {
      id: m.id,
      name: m.name,
      reasoning: false,
      attachment: true,
      tool_call: false,
      temperature: false,
      fast: false,
      serviceTiers: [],
      limit: {
        context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
        output: m.output || 128000,
      },
      modalities: {
        input: ["text", "image"],
        output: ["image"],
      },
      variants: {},
      provider: {
        npm: NPM_CHAT,
        api: VIRTUAL_BASE_URL,
      },
      also: [NPM_RESPONSES, NPM_ANTHROPIC],
    }
  }
  const variants = Object.fromEntries((m.efforts || ["low", "medium", "high", "xhigh", "max"]).map((e) => [e, {}]))
  const serviceTiers = toMagpieServiceTiers(m.serviceTiers)
  const fast = serviceTiers.includes("priority")
  return {
    id: m.id,
    name: m.name,
    reasoning: true,
    attachment: m.image !== false,
    tool_call: true,
    temperature: false,
    fast,
    serviceTiers,
    limit: {
      context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      output: m.output || 128000,
    },
    modalities: {
      input: m.image !== false ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    variants,
    provider: {
      npm: NPM_RESPONSES,
      api: VIRTUAL_BASE_URL,
    },
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

function toRuntimeModel(m, { maxContextWindow = true } = {}) {
  if (m.imageOutput || isImageGenerationModel(m.id)) {
    return {
      id: m.id,
      providerID: PROVIDER_ID,
      name: m.name,
      api: {
        id: m.id,
        url: VIRTUAL_BASE_URL,
        npm: NPM_CHAT,
      },
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      fast: false,
      serviceTiers: [],
      limit: {
        context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
        output: m.output || 128000,
      },
      capabilities: {
        temperature: false,
        reasoning: false,
        attachment: true,
        toolcall: false,
        input: { text: true, image: true, audio: false, video: false, pdf: false },
        output: { text: false, image: true, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      variants: {},
      also: [NPM_RESPONSES, NPM_ANTHROPIC],
    }
  }
  const variants = Object.fromEntries((m.efforts || ["low", "medium", "high", "xhigh", "max"]).map((e) => [e, {}]))
  const serviceTiers = toMagpieServiceTiers(m.serviceTiers)
  const fast = serviceTiers.includes("priority")
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    name: m.name,
    api: {
      id: m.id,
      url: VIRTUAL_BASE_URL,
      npm: NPM_RESPONSES,
    },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    fast,
    serviceTiers,
    limit: {
      context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      output: m.output || 128000,
    },
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: m.image !== false,
      toolcall: true,
      input: { text: true, image: m.image !== false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    variants,
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

function formatPlanName(planType) {
  const s = String(planType || "").replace(/^PLAN_TYPE_/i, "").toLowerCase()
  if (!s) return ""
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function getBoolOption(magpie, key, fallback) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    if (typeof val === "boolean") return val
  } catch {}
  return fallback
}

function getOrbitMode(magpie) {
  let value
  try {
    value = magpie?.option?.(PROVIDER_ID, "orbit_mode")
  } catch {}
  return resolveOrbitMode(value)
}

function getOrbitEffort(magpie) {
  let value
  try {
    value = magpie?.option?.(PROVIDER_ID, "orbit_effort")
  } catch {}
  return resolveOrbitEffort(value)
}

async function importLocalCodexSignIn({ signal } = {}) {
  return {
    url: "",
    instructions: "Importing active Codex Desktop / CLI login from ~/.codex/auth.json…",
    method: "auto",
    async callback() {
      const authPath = defaultCodexAuthPath()
      const local = readLocalCodexAuth(authPath)
      if (!local) {
        return { type: "failed", error: `Not found: ${authPath}. Please sign in to Codex Desktop / CLI first.` }
      }
      // Verify the credential against codex-cloud-backend DiscoveryService/ListModels.
      try {
        await listLiveModels(local, { signal })
      } catch (err) {
        return { type: "failed", error: err?.message || String(err) }
      }
      return {
        type: "success",
        provider: PROVIDER_ID,
        access: local.accessToken,
        // Keep refresh empty for borrowed local logins so we never race/burn Codex Desktop's rotating refresh token.
        refresh: "",
        expires: local.expires || 0,
        accountId: local.email || local.accountId || "codex-local",
        metadata: {
          accountId: local.accountId,
          email: local.email,
          plan: local.plan,
          userId: local.userId,
          isFedramp: Boolean(local.isFedramp),
          idToken: local.idToken,
          source: "codex-cli",
          authPath,
        },
      }
    },
  }
}

export async function CodexAeonPlugin({ client, magpie } = {}, pluginOptions = {}) {
  // Start the local gateway only when invoked by Magpie (never on static import); see watchLocalService.
  const rawPort = Number(pluginOptions?.port)
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_LOCAL_PORT
  const gatewayOff =
    pluginOptions?.localProxy === false ||
    pluginOptions?.local_proxy === false ||
    process.env.CODEX_AEON_DISABLE_LOCAL_SERVER === "1"
  if (!gatewayOff) await watchLocalService(magpie, port, pluginOptions)

  async function persistRefreshedAuth(oldAuth, cred) {
    if (!cred?.refreshed || !client?.auth?.set) return
    try {
      const md = oldAuth?.metadata && typeof oldAuth.metadata === "object" ? oldAuth.metadata : {}
      await client.auth.set({
        path: { id: PROVIDER_ID },
        body: {
          type: "oauth",
          access: cred.accessToken,
          refresh: cred.refreshToken || oldAuth?.refresh || "",
          expires: cred.expires || 0,
          accountId: cred.email || cred.accountId || oldAuth?.accountId || "",
          metadata: {
            ...md,
            accountId: cred.accountId || md.accountId || "",
            email: cred.email || md.email || "",
            plan: cred.plan || md.plan || "",
            userId: cred.userId || md.userId || "",
            isFedramp: Boolean(cred.isFedramp || md.isFedramp),
            idToken: cred.idToken || md.idToken || "",
          },
        },
      })
    } catch {}
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: ICON_DATA_URI,
      refreshLead: 5 * 60 * 1000,
      keepAlive: true,
      rotating: true,
      importFrom: "Codex auth.json (~/.codex/auth.json)",
      importFroms: {
        zh: "Codex 登录文件 (~/.codex/auth.json)",
        en: "Codex auth.json (~/.codex/auth.json)",
      },
      options: [
        {
          key: "local_proxy",
          placement: "top",
          default: true,
          label: "Local gateway & test console (127.0.0.1:14326)",
          labels: {
            zh: "开启本地网关与测试台 (127.0.0.1:14326)",
            en: "Local gateway & test console (127.0.0.1:14326)",
          },
          description: "Runs the local OpenAI Responses / Chat / Anthropic HTTP proxy and visual test console. /v1 calls need a cae_ key from the console.",
          descriptions: {
            zh: "在 127.0.0.1:14326 运行本地 OpenAI Responses / Chat / Anthropic 代理及可视化测试控制台。调用 /v1 需携带控制台里的 cae_ 访问密钥。",
          },
        },
        {
          key: "ultrafast_mode",
          placement: "top",
          default: false,
          label: "Default Ultra Fast mode (service_tier='ultrafast')",
          labels: {
            zh: "默认开启 Ultra Fast 极速模式 (service_tier='ultrafast')",
            en: "Default Ultra Fast mode (service_tier='ultrafast')",
          },
          description: "Sends serviceTier='ultrafast' on aeon_child Prewarm and AddUserMessage (highest speed tier on supported models).",
          descriptions: {
            zh: "调用方未显式关闭时，默认以 serviceTier='ultrafast' 发起请求（最高极速档，支持 gpt-6.2-sol / gpt-6.2-astra / gpt-6.1-sol / gpt-6-astra）。",
          },
        },
        {
          key: "fast_mode",
          placement: "top",
          default: false,
          label: "Default Fast mode (service_tier='fast')",
          labels: {
            zh: "默认开启 Fast 加速模式 (service_tier='fast')",
            en: "Default Fast mode (service_tier='fast')",
          },
          description: "Sends serviceTier='fast' on aeon_child Prewarm and AddUserMessage when the caller does not specify service_tier.",
          descriptions: {
            zh: "调用方未显式传入 service_tier 时，默认以 serviceTier='fast' 发起请求（约 1.5x~2x 生成速度，部分模型会增加配额消耗）。",
          },
        },
        {
          key: "max_context_window",
          placement: "top",
          default: true,
          label: "Max context window (872K / 828K effective)",
          labels: {
            zh: "开启最大上下文窗口 (872K / 有效 828K)",
            en: "Max context window (872K / 828K effective)",
          },
          description: "Sends config.model_context_window=872000 on aeon_child Prewarm to unlock Codex Cloud's 872K (828.4K effective) maximum context window.",
          descriptions: {
            zh: "在 aeon_child Prewarm 中传入 config.model_context_window=872000，解锁 Codex Cloud 服务端最大 872K（95% 有效 828.4K）上下文窗口。",
          },
        },
        {
          key: "max_effort",
          placement: "top",
          default: false,
          label: "Default Max reasoning effort (reasoning.effort='max')",
          labels: {
            zh: "默认使用 Max 思考档位 (reasoning.effort='max')",
            en: "Default Max reasoning effort (reasoning.effort='max')",
          },
          description: "Uses effort='max' when the caller does not specify reasoning.effort.",
          descriptions: {
            zh: "调用方未显式传入思考等级时，默认按 effort='max'发起请求。",
          },
        },
        {
          key: "reasoning_summary",
          default: true,
          label: "Stream reasoning summary",
          labels: {
            zh: "流式输出思考摘要",
            en: "Stream reasoning summary",
          },
          description: "Requests auto reasoning summary deltas from ThreadService/Attach.",
          descriptions: {
            zh: "请求 AddUserMessage 返回自动思考摘要并通过 Attach 实时流式透传。",
          },
        },
        {
          key: "warm_thread_pool",
          default: true,
          label: "Prewarm standby aeon_child threads",
          labels: {
            zh: "预热空闲 aeon_child 线程（提速）",
            en: "Prewarm standby aeon_child threads",
          },
          description: "Keeps clean unused prewarmed aeon_child threads ready to cut first-token latency.",
          descriptions: {
            zh: "后台保持干净的未用 aeon_child 预热线程，显著降低首字延迟且零会话串扰。",
          },
        },
        {
          key: "orbit_mode",
          placement: "top",
          default: true,
          label: "Orbit/Dot transport (does not use Codex 5h/7d quota)",
          labels: {
            zh: "走 Orbit/Dot 独立通道（不占 Codex 5h/7d 额度）",
          },
          description: "Uses an unofficial endpoint for text-only chat. Requests with tools, images, or files fall back to aeon_child and consume Codex quota.",
          descriptions: {
            zh: "纯文本对话使用非官方接口。含工具、图片或文件的请求会回退到 aeon_child，消耗 Codex 额度。",
          },
        },
        {
          key: "orbit_legacy_fallback",
          placement: "top",
          default: false,
          label: "Fall back to legacy aeon_child when Orbit cannot serve (uses Codex quota)",
          labels: {
            zh: "Orbit 不支持时回退旧通道（消耗 Codex 额度）",
            en: "Fall back to legacy aeon_child when Orbit cannot serve (uses Codex quota)",
          },
          description: "When Orbit mode is on and a request cannot use Orbit text or the native tool bridge, fall back to legacy aeon_child (consumes Codex 5h/7d quota) instead of returning 400.",
          descriptions: {
            zh: "Orbit 模式开启且请求无法走 Orbit 纯文本或原生工具桥时，回退旧通道 aeon_child（消耗 Codex 5h/7d 额度），而不是返回 400。",
          },
        },
        {
          key: "orbit_default_workspace",
          placement: "top",
          default: true,
          label: "Use a default workspace when the request has no cwd",
          labels: {
            zh: "请求没有工作目录时使用插件默认目录",
            en: "Use a default workspace when the request has no cwd",
          },
          description: "When Chat/Anthropic clients omit <cwd>, the native tool bridge uses a dedicated empty plugin directory as the Orbit workspace. Tools still run on the client, and this directory is not a security sandbox. Disable to keep returning 400.",
          descriptions: {
            zh: "Chat/Anthropic 客户端不带 <cwd> 时，原生工具桥用插件专用空目录作为 Orbit 工作区；工具仍由客户端执行，此目录不是安全沙箱；关闭则保持原 400。",
          },
        },
        {
          key: "image_dot_fallback",
          placement: "top",
          default: false,
          label: "Fall back to legacy aeon_child when direct image generation fails (uses Codex quota)",
          labels: {
            zh: "生图直连失败时回退旧通道（消耗 Codex 额度）",
            en: "Fall back to legacy aeon_child when direct image generation fails (uses Codex quota)",
          },
          description: "When image route is auto and the direct Codex Images endpoint fails, fall back to legacy aeon_child (consumes Codex 5h/7d quota) instead of returning the direct error.",
          descriptions: {
            zh: "生图路由为 auto 且 Codex 直连生图接口失败时，回退旧通道 aeon_child（消耗 Codex 5h/7d 额度），而不是直接返回直连错误。",
          },
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "Import local Codex login (~/.codex/auth.json)",
          labels: {
            zh: "一键导入本机 Codex 登录 (~/.codex/auth.json)",
            en: "Import local Codex login (~/.codex/auth.json)",
          },
          authorize: importLocalCodexSignIn,
        },
        {
          type: "api",
          label: "ChatGPT Access Token (JWT)",
          labels: {
            zh: "粘贴 ChatGPT Access Token (JWT)",
            en: "ChatGPT Access Token (JWT)",
          },
          placeholder: "eyJhbGciOiJSUzI1NiIs...",
        },
      ],

      async import(texts, { signal } = {}) {
        const results = []
        for (const text of texts) {
          try {
            const parsed = parseCodexAuthText(text, "imported auth.json")
            await listLiveModels(parsed, { signal })
            results.push({
              type: "success",
              provider: PROVIDER_ID,
              access: parsed.accessToken,
              // Never store Codex CLI/Desktop's rotating refresh_token from an imported auth.json:
              // spending it would rotate the token and sign Codex out on its next refresh.
              refresh: "",
              expires: parsed.expires || 0,
              accountId: parsed.email || parsed.accountId || "codex-imported",
              metadata: {
                accountId: parsed.accountId,
                email: parsed.email,
                plan: parsed.plan,
                userId: parsed.userId,
                isFedramp: Boolean(parsed.isFedramp),
                idToken: parsed.idToken,
                source: "codex-cli",
              },
            })
          } catch (err) {
            results.push({ type: "failed", error: err?.message || String(err) })
          }
        }
        return results
      },

      async refresh(auth) {
        if (!auth || auth.type !== "oauth") return undefined
        const md = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
        // An imported Codex CLI login is never refreshed with Codex's own rotating refresh token;
        // when it expires the user imports again.
        if (md.source === "codex-cli" || md.source === "magpie-codex" || md.source === "import") return undefined
        if (!auth.refresh) return undefined
        const next = await refreshOAuthToken(auth.refresh)
        return {
          access: next.accessToken,
          refresh: next.refreshToken,
          expires: next.expires,
          accountId: next.email || next.accountId || auth.accountId,
          metadata: { ...md, accountId: next.accountId || md.accountId, email: next.email || md.email, plan: next.plan || md.plan, idToken: next.idToken || md.idToken },
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const stored = await getAuth()
        const cred = await resolveUpstreamCredential(stored, { signal })
        if (!cred) return { error: "not signed in", signIn: "kept" }
        await persistRefreshedAuth(stored, cred)
        if (getOrbitMode(magpie)) {
          return {
            plan: formatPlanName(cred.plan),
            user: cred.email || cred.accountId || "",
            windows: [],
            signIn: "renewed",
          }
        }
        try {
          const rl = await readAccountRateLimits(cred, { signal })
          if (!rl) return { user: cred.email || cred.accountId, plan: formatPlanName(cred.plan), windows: [], signIn: "kept" }
          const windows = []
          if (rl.primary) {
            const mins = Number(rl.primary.windowDurationMins || 300)
            windows.push({
              name: mins === 300 ? "5h" : `${Math.round(mins / 60)}h`,
              used: Number(rl.primary.usedPercent || 0),
              resetsAt: rl.primary.resetsAt ? Number(rl.primary.resetsAt) : undefined,
              span: mins * 60,
            })
          }
          if (rl.secondary) {
            const mins = Number(rl.secondary.windowDurationMins || 10080)
            windows.push({
              name: mins >= 10080 ? "7d" : `${Math.round(mins / 1440)}d`,
              used: Number(rl.secondary.usedPercent || 0),
              resetsAt: rl.secondary.resetsAt ? Number(rl.secondary.resetsAt) : undefined,
              span: mins * 60,
            })
          }
          return {
            plan: formatPlanName(rl.planType || cred.plan),
            user: cred.email || cred.accountId || "",
            balance: rl.credits?.hasCredits ? String(rl.credits.balance ?? "0") : "",
            windows,
            signIn: "renewed",
          }
        } catch (err) {
          return {
            error: err?.message || String(err),
            signIn: err?.signIn || "kept",
          }
        }
      },

      async loader(getAuth) {
        nudgeLocalService()
        const stored = await getAuth()
        const cred = await resolveUpstreamCredential(stored)
        if (!cred) return {}
        await persistRefreshedAuth(stored, cred)

        return {
          baseURL: VIRTUAL_BASE_URL,
          apiKey: cred.accessToken,
          async fetch(input, init = {}) {
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || ""
            const pathname = new URL(rawUrl, VIRTUAL_BASE_URL).pathname
            const method = (init.method || (input instanceof Request ? input.method : "POST")).toUpperCase()
            const signal = init.signal || (input instanceof Request ? input.signal : undefined)
            const inferredProto = /\/messages\/?$/i.test(pathname)
              ? "anthropic"
              : /\/responses\/?$/i.test(pathname)
                ? "responses"
                : "chat"

            if (/\/responses\/compact\/?$/i.test(pathname)) {
              return Response.json(
                {
                  error: {
                    message: "Server-side /responses/compact is not supported by ChatGPT Dot; fall back to local history compaction.",
                    type: "invalid_request_error",
                    code: "unsupported_endpoint",
                  },
                },
                { status: 404 },
              )
            }

            const isModels = method === "GET" && /\/models\/?$/i.test(pathname)
            const isResponses = method === "POST" && /\/responses\/?$/i.test(pathname)
            const isMessages = method === "POST" && /\/messages\/?$/i.test(pathname)
            const isChat = method === "POST" && /\/chat\/completions\/?$/i.test(pathname)
            const isImageGen = method === "POST" && /\/images\/generations\/?$/i.test(pathname)
            const isImageEdit = method === "POST" && /\/images\/edits\/?$/i.test(pathname)
            if (!isModels && !isResponses && !isMessages && !isChat && !isImageGen && !isImageEdit) {
              return Response.json(
                {
                  error: {
                    message: `Unsupported ChatGPT Dot endpoint: ${method} ${pathname}`,
                    type: "invalid_request_error",
                    code: "unsupported_endpoint",
                  },
                },
                { status: 404 },
              )
            }

            let freshStored = stored
            let liveCred
            try {
              freshStored = await getAuth().catch(() => stored)
              liveCred = (await resolveUpstreamCredential(freshStored, { signal })) || cred
              await persistRefreshedAuth(freshStored, liveCred)
            } catch (err) {
              if (signal?.aborted) throw err
              return buildProtocolErrorResponse(inferredProto, err)
            }

            const storeMaxCtx = localServiceRef?.store?.get?.()?.maxContextWindow
            const maxCtxEnabled = storeMaxCtx === false ? false : getBoolOption(magpie, "max_context_window", true)

            if (isModels) {
              const live = await listLiveModels(liveCred, { signal }).catch(() => [])
              return Response.json(
                buildModelsListResponse(mergeWithImageModels(live.length ? live : DEFAULT_MODELS), {
                  maxContextWindow: maxCtxEnabled,
                }),
              )
            }

            if (isImageGen || isImageEdit) {
              const contentType = readHeaderValue(init, input, "content-type") || ""
              let formData = null
              let rawBody = null
              if (typeof FormData !== "undefined" && init.body instanceof FormData) {
                formData = init.body
              } else if (typeof init.body === "string") {
                rawBody = init.body
              } else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
                rawBody = Buffer.from(init.body)
              } else if (init.body instanceof ArrayBuffer) {
                rawBody = Buffer.from(init.body)
              } else if (init.body && typeof init.body.arrayBuffer === "function") {
                rawBody = Buffer.from(await init.body.arrayBuffer())
              } else if (init.body && typeof init.body.getReader === "function") {
                rawBody = Buffer.from(await new Response(init.body).arrayBuffer())
              } else if (input instanceof Request) {
                if (contentType.toLowerCase().includes("multipart/form-data")) {
                  formData = await input.formData()
                } else {
                  rawBody = Buffer.from(await input.arrayBuffer())
                }
              }

              let imgReq
              try {
                imgReq = await parseImageRequestPayload({
                  contentType,
                  rawBody,
                  formData,
                  isEdit: isImageEdit,
                })
              } catch (err) {
                return buildProtocolErrorResponse("chat", err)
              }

              const storeDefaultTier = normalizeServiceTier(localServiceRef?.store?.get?.()?.defaultServiceTier, null)
              const optionDefaultTier = getBoolOption(magpie, "ultrafast_mode", false)
                ? "ultrafast"
                : getBoolOption(magpie, "fast_mode", false)
                  ? "fast"
                  : null
              const headerTier = normalizeServiceTier(readHeaderValue(init, input, "x-codex-service-tier"), null)
              const backendModel = readHeaderValue(init, input, "x-codex-image-backend") || ""
              const imageRoute = readHeaderValue(init, input, "x-codex-image-route") || "auto"

              try {
                return await executeImageGenerationRequest(imgReq, liveCred, {
                  signal,
                  serviceTier: headerTier ?? optionDefaultTier ?? storeDefaultTier,
                  backendModel,
                  imageRoute,
                  allowAutoDotFallback: getBoolOption(magpie, "image_dot_fallback", false),
                })
              } catch (err) {
                if (signal?.aborted) throw err
                return buildProtocolErrorResponse("chat", err)
              }
            }

            let bodyText = ""
            if (typeof init.body === "string") bodyText = init.body
            else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) bodyText = Buffer.from(init.body).toString("utf8")
            else if (input instanceof Request) bodyText = await input.text()

            let body = {}
            try {
              body = bodyText ? JSON.parse(bodyText) : {}
            } catch {
              return Response.json({ error: { message: "Invalid JSON request body", type: "invalid_request_error" } }, { status: 400 })
            }

            const storeDefaultTier = normalizeServiceTier(localServiceRef?.store?.get?.()?.defaultServiceTier, null)
            const optionDefaultTier = getBoolOption(magpie, "ultrafast_mode", false)
              ? "ultrafast"
              : getBoolOption(magpie, "fast_mode", false)
                ? "fast"
                : null
            const storeDefaultEffort = localServiceRef?.store?.get?.()?.defaultEffort
              ? normalizeEffort(localServiceRef.store.get().defaultEffort, "medium")
              : "medium"
            const defaultEffort = getBoolOption(magpie, "max_effort", false) ? "max" : storeDefaultEffort
            const defaults = {
              defaultEffort,
              headerEffort: readHeaderValue(init, input, "x-codex-reasoning-effort"),
              defaultServiceTier: optionDefaultTier || storeDefaultTier,
              headerServiceTier: readHeaderValue(init, input, "x-codex-service-tier"),
              modelContextWindow: maxCtxEnabled ? MAX_MODEL_CONTEXT_WINDOW : null,
              headerContextWindow: readHeaderValue(init, input, "x-codex-context-window"),
              reasoningSummary: getBoolOption(magpie, "reasoning_summary", true),
            }
            const warmPool = getBoolOption(magpie, "warm_thread_pool", true)

            let parsed
            if (isResponses) {
              parsed = parseResponsesRequest(body, defaults)
            } else if (isMessages) {
              parsed = parseAnthropicRequest(body, defaults)
            } else {
              parsed = parseChatRequest(body, defaults)
            }

            const protocol = isResponses ? "responses" : isMessages ? "anthropic" : "chat"
            if (getOrbitMode(magpie)) {
              const route = orbitRoute(protocol, body, getBoolOption(magpie, "orbit_legacy_fallback", false))
              if (route.native) {
                try {
                  let defaultRoot
                  if (!process.env.CHATGPT_DOT_ORBIT_ROOT && getBoolOption(magpie, "orbit_default_workspace", true)) {
                    try {
                      defaultRoot = defaultOrbitWorkspaceRoot()
                    } catch {}
                  }
                  const configured = process.env.CHATGPT_DOT_ORBIT_ROOT || defaultRoot
                  const root = resolveOrbitToolsRoot(body, configured)
                  if (defaultRoot && root === defaultRoot) {
                    console.log(`[orbit-native] root_source=default root=${root}`)
                  }
                  return await diagnose("Magpie", parsed, "Orbit 工具", resolveNativeEffort(body, parsed.effort), signal,
                    () => executeOrbitNativeResponse({
                      body,
                      root,
                      signal,
                      orbitOptions: {
                        serviceTier: parsed.serviceTier,
                        contextWindow: parsed.modelContextWindow,
                        effort: parsed.effort,
                      },
                    }))
                } catch (err) {
                  if (signal?.aborted) throw err
                  return buildProtocolErrorResponse(protocol, err)
                }
              }
              if (route.text) {
                try {
                  return await diagnose("Magpie", parsed, "Orbit 文本", parsed.effort, signal,
                    onComplete => executeOrbitRequest({
                      protocol, body, cred: liveCred, signal,
                      effort: parsed.effort || getOrbitEffort(magpie),
                      serviceTier: parsed.serviceTier,
                      contextWindow: parsed.modelContextWindow,
                      onComplete,
                    }))
                } catch (err) {
                  if (signal?.aborted) throw err
                  return buildProtocolErrorResponse(protocol, err)
                }
              }
              if (route.blocked) {
                return diagnose("Magpie", parsed, "Orbit 拦截", null, signal,
                  () => Response.json(route.blocked, { status: 400 }))
              }
            }

            // The legacy aeon_child path consumes Codex quota.
            const runWithCred = (activeCred) =>
              diagnose("Magpie", parsed, "Aeon", parsed.effort, signal,
                onComplete => executeProtocolRequest(parsed, activeCred, {
                  warmPool,
                  signal,
                  imageRoute: readHeaderValue(init, input, "x-codex-image-route") || "auto",
                  onComplete(result) {
                    onComplete(result)
                    const { model, usage } = result
                    if (usage && typeof magpie?.usage === "function") {
                      try {
                        magpie.usage(PROVIDER_ID, {
                          model,
                          inputTokens: usage.inputTokens,
                          cachedInputTokens: usage.cachedInputTokens,
                          outputTokens: usage.outputTokens,
                        })
                      } catch {}
                    }
                  },
                }))

            try {
              return await runWithCred(liveCred)
            } catch (err) {
              if (signal?.aborted) throw err
              const isAuthErr = err?.httpStatus === 401 || err?.signIn === "expired"
              if (isAuthErr && liveCred.refreshToken) {
                const renewed = await resolveUpstreamCredential(freshStored || stored, {
                  forceRefresh: true,
                  signal,
                }).catch(() => null)
                if (renewed?.accessToken && renewed.accessToken !== liveCred.accessToken) {
                  await persistRefreshedAuth(freshStored || stored, renewed)
                  try {
                    return await runWithCred(renewed)
                  } catch (retryErr) {
                    if (signal?.aborted) throw retryErr
                    return buildProtocolErrorResponse(parsed.protocol, retryErr)
                  }
                }
              }
              return buildProtocolErrorResponse(parsed.protocol, err)
            }
          },
        }
      },
    },

    async config(config) {
      nudgeLocalService()
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      const storeMaxCtx = localServiceRef?.store?.get?.()?.maxContextWindow
      const maxCtxEnabled = storeMaxCtx !== false
      const defaultMap = Object.fromEntries(
        mergeWithImageModels(DEFAULT_MODELS).map((m) => [m.id, toConfigModel(m, { maxContextWindow: maxCtxEnabled })]),
      )
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM_RESPONSES,
        api: VIRTUAL_BASE_URL,
        ...was,
        models: { ...defaultMap, ...(was.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        nudgeLocalService()
        const cred = await resolveUpstreamCredential(auth, { signal }).catch(() => null)
        if (!cred) {
          if (!provider?.models || typeof provider.models !== "object") return provider?.models
          return Object.fromEntries(
            Object.entries(provider.models).map(([id, m]) => {
              if (!m || typeof m !== "object") return [id, m]
              const isImg = Boolean(m.imageOutput || m.capabilities?.output?.image || isImageGenerationModel(m.id || id))
              if (isImg) return [id, { ...m, fast: false, serviceTiers: [] }]
              const serviceTiers = toMagpieServiceTiers(m.serviceTiers)
              const fast = typeof m.fast === "boolean" ? m.fast : serviceTiers.includes("priority")
              return [id, { ...m, fast, serviceTiers }]
            }),
          )
        }
        await persistRefreshedAuth(auth, cred)
        const storeMaxCtx = localServiceRef?.store?.get?.()?.maxContextWindow
        const maxCtxEnabled = storeMaxCtx === false ? false : getBoolOption(magpie, "max_context_window", true)
        try {
          const live = await listLiveModels(cred, { signal })
          if (live.length > 0) {
            return Object.fromEntries(
              mergeWithImageModels(live).map((m) => [m.id, toRuntimeModel(m, { maxContextWindow: maxCtxEnabled })]),
            )
          }
        } catch (err) {
          const fallback = Object.fromEntries(
            mergeWithImageModels(DEFAULT_MODELS).map((m) => [m.id, toRuntimeModel(m, { maxContextWindow: maxCtxEnabled })]),
          )
          fallback[FELL_BACK] = true
          fallback[FELL_BACK_WHY] = err?.message || String(err)
          if (err?.signIn === "expired") throw err
          return fallback
        }
        const fallback = Object.fromEntries(
          mergeWithImageModels(DEFAULT_MODELS).map((m) => [m.id, toRuntimeModel(m, { maxContextWindow: maxCtxEnabled })]),
        )
        fallback[FELL_BACK] = true
        return fallback
      },
    },
  }
}
