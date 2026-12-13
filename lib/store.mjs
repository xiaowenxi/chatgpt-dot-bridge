import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import {
  DEFAULT_IMAGE_MODELS,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  ICON_DATA_URI,
  LEGACY_ICON_DATA_URI,
  MAX_MODEL_CONTEXT_WINDOW,
  PROVIDER_ID,
  PROVIDER_NAME,
  VALID_EFFORTS,
  modelEfforts,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.mjs"

export function defaultStatePath() {
  if (process.env.CODEX_AEON_STATE_PATH?.trim()) {
    return path.resolve(process.env.CODEX_AEON_STATE_PATH.trim())
  }
  const base = process.env.MAGPIE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "magpie")
  return path.join(base, "codex-aeon-state.json")
}

export function generateCallerKey() {
  return `cae_${crypto.randomBytes(20).toString("hex")}`
}

export function maskSecret(key) {
  const s = String(key || "")
  if (s.length <= 10) return s ? `${s.slice(0, 3)}...` : ""
  return `${s.slice(0, 4)}...${s.slice(-4)}`
}

export function defaultState(port = DEFAULT_LOCAL_PORT) {
  const firstKey = generateCallerKey()
  return {
    version: 1,
    enabled: true,
    name: PROVIDER_NAME,
    id: PROVIDER_ID,
    protocol: "responses", // "chat" | "responses" | "anthropic"
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    icon: ICON_DATA_URI,
    iconPreset: "cube",
    defaultEffort: "max",
    defaultServiceTier: "",
    maxContextWindow: true,
    reasoningSummary: true,
    warmThreadPool: true,
    orbitLegacyFallback: false,
    requireCallerKey: true,
    keyPolicy: 2,
    accounts: [
      {
        id: crypto.randomUUID(),
        key: firstKey,
        label: "default",
        active: true,
        concurrencyLimit: 0,
        spendLimit: 0,
        balance: null,
        createdAt: new Date().toISOString(),
      },
    ],
    models: [...DEFAULT_MODELS, ...DEFAULT_IMAGE_MODELS].map((m) => ({
      ...m,
      selected: true,
      usageCount: 0,
      lastTest: null,
    })),
    customModels: [],
    usageHistory: [],
    upstreamAuth: null, // The plugin's own upstream sign-in (imported Codex login or manual token)
  }
}

export class StateStore {
  constructor(filePath = defaultStatePath(), port = DEFAULT_LOCAL_PORT) {
    this.filePath = filePath
    this.port = port
    this.state = this._load()
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"))
        const base = defaultState(this.port)
        const defaultsById = new Map([...DEFAULT_MODELS, ...DEFAULT_IMAGE_MODELS].map((m) => [m.id, m]))
        const reconciledModels =
          Array.isArray(parsed.models) && parsed.models.length > 0
            ? parsed.models.map((m) => {
                const def = m?.id ? defaultsById.get(m.id) : null
                const cleanedEfforts = Array.isArray(m?.efforts)
                  ? [...new Set(m.efforts.map((e) => String(e || "").trim().toLowerCase()).filter((e) => VALID_EFFORTS.includes(e)))]
                  : null
                if (!def) {
                  return cleanedEfforts ? { ...m, efforts: modelEfforts(m.id, cleanedEfforts) } : m
                }
                const curCtx = Number(m.context || 0)
                const nextCtx = curCtx >= def.context ? curCtx : def.context
                return {
                  ...m,
                  context: nextCtx,
                  maxContext: Number(m.maxContext || 0) || def.maxContext,
                  efforts: def.efforts ? modelEfforts(def.id, cleanedEfforts ?? def.efforts) : def.efforts,
                  serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : (def.serviceTiers || ["fast"]),
                  ...(def.imageOutput ? { imageOutput: true, backendModel: def.backendModel } : {}),
                }
              })
            : base.models
        for (const im of DEFAULT_IMAGE_MODELS) {
          if (!reconciledModels.some((x) => x.id === im.id)) {
            reconciledModels.push({ ...im, selected: true, usageCount: 0, lastTest: null })
          }
        }
        const merged = {
          ...base,
          ...parsed,
          defaultEffort: normalizeEffort(parsed.defaultEffort, base.defaultEffort),
          port: parsed.port || this.port,
          icon: !parsed.icon || parsed.icon === LEGACY_ICON_DATA_URI ? ICON_DATA_URI : parsed.icon,
          accounts: Array.isArray(parsed.accounts) && parsed.accounts.length > 0 ? parsed.accounts : base.accounts,
          models: reconciledModels,
          customModels: Array.isArray(parsed.customModels) ? parsed.customModels : [],
          usageHistory: Array.isArray(parsed.usageHistory) ? parsed.usageHistory.slice(-200) : [],
        }
        // State saved before caller keys became mandatory by default.
        if (parsed.keyPolicy !== 2) {
          merged.requireCallerKey = true
          merged.keyPolicy = 2
        }
        if (!merged.accounts.some((a) => a.active)) {
          merged.accounts[0].active = true
        }
        return merged
      }
    } catch {
      // Corrupt state falls back cleanly and re-persists on next write.
    }
    const fresh = defaultState(this.port)
    this._save(fresh)
    return fresh
  }

  _save(next = this.state) {
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    const serialized = JSON.stringify(next, null, 2)
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 })
      try {
        fs.renameSync(tmp, this.filePath)
      } catch {
        fs.writeFileSync(this.filePath, serialized, { encoding: "utf8", mode: 0o600 })
        try {
          fs.unlinkSync(tmp)
        } catch {}
      }
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {}
      // Non-fatal in read-only test environments.
    }
  }

  get() {
    return this.state
  }

  update(patch) {
    const s = this.state
    if (typeof patch.orbitLegacyFallback === "boolean") s.orbitLegacyFallback = patch.orbitLegacyFallback
    if (typeof patch.enabled === "boolean") s.enabled = patch.enabled
    if (typeof patch.name === "string" && patch.name.trim()) s.name = patch.name.trim().slice(0, 64)
    if (typeof patch.id === "string" && /^[a-z0-9][a-z0-9._-]{0,40}$/i.test(patch.id.trim())) {
      s.id = patch.id.trim()
    }
    if (["chat", "responses", "anthropic"].includes(patch.protocol)) s.protocol = patch.protocol
    if (typeof patch.baseUrl === "string" && patch.baseUrl.trim()) s.baseUrl = patch.baseUrl.trim()
    if (typeof patch.icon === "string" && /^(data:image\/|https:\/\/)/i.test(patch.icon.trim())) {
      s.icon = patch.icon.trim()
    }
    if (typeof patch.iconPreset === "string") s.iconPreset = patch.iconPreset.slice(0, 32)
    if (typeof patch.defaultEffort === "string") {
      s.defaultEffort = normalizeEffort(patch.defaultEffort, s.defaultEffort || "max")
    }
    if (patch.defaultServiceTier !== undefined) {
      s.defaultServiceTier = normalizeServiceTier(patch.defaultServiceTier, null) || ""
    }
    if (typeof patch.maxContextWindow === "boolean") s.maxContextWindow = patch.maxContextWindow
    if (typeof patch.reasoningSummary === "boolean") s.reasoningSummary = patch.reasoningSummary
    if (typeof patch.warmThreadPool === "boolean") s.warmThreadPool = patch.warmThreadPool
    if (typeof patch.requireCallerKey === "boolean") s.requireCallerKey = patch.requireCallerKey
    if (Array.isArray(patch.selectedModelIds)) {
      const wanted = new Set(patch.selectedModelIds.map(String))
      for (const m of s.models) m.selected = wanted.has(m.id)
    }
    if (patch.upstreamAuth !== undefined) {
      s.upstreamAuth = patch.upstreamAuth
    }
    this._save()
    return s
  }

  syncModels(liveList) {
    if (!Array.isArray(liveList) || liveList.length === 0) return this.state.models
    const prevById = new Map(this.state.models.map((m) => [m.id, m]))
    const next = liveList.map((m) => {
      const old = prevById.get(m.id)
      return {
        ...m,
        selected: old ? old.selected : true,
        usageCount: old?.usageCount ?? 0,
        lastTest: old?.lastTest ?? null,
      }
    })
    for (const im of DEFAULT_IMAGE_MODELS) {
      if (!next.some((x) => x.id === im.id)) {
        const old = prevById.get(im.id)
        next.push({ ...im, selected: old ? old.selected : true, usageCount: old?.usageCount ?? 0, lastTest: old?.lastTest ?? null })
      }
    }
    for (const cm of this.state.customModels) {
      if (!next.some((x) => x.id === cm.id)) {
        const old = prevById.get(cm.id)
        next.push({ ...cm, selected: old ? old.selected : true, usageCount: old?.usageCount ?? 0, lastTest: old?.lastTest ?? null })
      }
    }
    this.state.models = next
    this._save()
    return next
  }

  addCustomModel(id, displayName) {
    const cleanId = String(id || "").trim()
    if (!cleanId) throw new Error("Model ID is required")
    if (this.state.models.some((m) => m.id === cleanId)) {
      const existing = this.state.models.find((m) => m.id === cleanId)
      existing.selected = true
      this._save()
      return existing
    }
    const cleanName = (displayName && String(displayName).trim()) || cleanId
    const entry = {
      id: cleanId,
      displayName: cleanName,
      name: cleanName.startsWith("ChatGPT Dot") || cleanName.startsWith("Codex Aeon") ? cleanName : `ChatGPT Dot · ${cleanName}`,
      context: 272000,
      maxContext: MAX_MODEL_CONTEXT_WINDOW,
      output: 128000,
      efforts: modelEfforts(cleanId),
      defaultEffort: "medium",
      serviceTiers: ["fast"],
      family: "custom",
      latest: true,
      image: true,
      custom: true,
      selected: true,
      usageCount: 0,
      lastTest: null,
    }
    this.state.customModels.push(entry)
    this.state.models.push(entry)
    this._save()
    return entry
  }

  recordModelTest(modelId, result) {
    const m = this.state.models.find((x) => x.id === modelId)
    if (m) {
      m.lastTest = { ...result, at: new Date().toISOString() }
    }
    this._save()
  }

  recordUsage(modelId, tokens = {}) {
    const m = this.state.models.find((x) => x.id === modelId)
    if (m) m.usageCount = (m.usageCount || 0) + 1
    this.state.usageHistory.push({
      at: new Date().toISOString(),
      model: modelId,
      inputTokens: Number(tokens.inputTokens || 0),
      cachedInputTokens: Number(tokens.cachedInputTokens || 0),
      outputTokens: Number(tokens.outputTokens || 0),
      reasoningOutputTokens: Number(tokens.reasoningOutputTokens || 0),
    })
    if (this.state.usageHistory.length > 200) {
      this.state.usageHistory = this.state.usageHistory.slice(-200)
    }
    this._save()
  }

  addAccount(key, label = "") {
    const k = (key && String(key).trim()) || generateCallerKey()
    const acct = {
      id: crypto.randomUUID(),
      key: k,
      label: label || `key-${this.state.accounts.length + 1}`,
      active: false,
      concurrencyLimit: 0,
      spendLimit: 0,
      balance: null,
      createdAt: new Date().toISOString(),
    }
    this.state.accounts.push(acct)
    this._save()
    return acct
  }

  updateAccount(id, patch) {
    const a = this.state.accounts.find((x) => x.id === id)
    if (!a) throw new Error("Account not found")
    if (typeof patch.key === "string" && patch.key.trim()) a.key = patch.key.trim()
    if (typeof patch.label === "string") a.label = patch.label.trim()
    if (typeof patch.concurrencyLimit === "number" && patch.concurrencyLimit >= 0) {
      a.concurrencyLimit = Math.trunc(patch.concurrencyLimit)
    }
    if (typeof patch.spendLimit === "number" && patch.spendLimit >= 0) {
      a.spendLimit = patch.spendLimit
    }
    if (patch.balance === null || (typeof patch.balance === "number" && Number.isFinite(patch.balance))) {
      a.balance = patch.balance
    }
    if (patch.active === true) {
      for (const item of this.state.accounts) item.active = item.id === id
    }
    this._save()
    return a
  }

  removeAccount(id) {
    if (this.state.accounts.length <= 1) throw new Error("Cannot delete the last caller key")
    this.state.accounts = this.state.accounts.filter((x) => x.id !== id)
    if (!this.state.accounts.some((x) => x.active)) {
      this.state.accounts[0].active = true
    }
    this._save()
  }

  isValidCallerKey(token, { force = false } = {}) {
    if (!this.state.requireCallerKey && !force) return true
    if (!token) return false
    return this.state.accounts.some((a) => a.key === token)
  }

  activeCallerKey() {
    return (this.state.accounts.find((a) => a.active) || this.state.accounts[0])?.key || ""
  }

  publicView() {
    const s = this.state
    return {
      enabled: s.enabled,
      name: s.name,
      id: s.id,
      protocol: s.protocol,
      port: s.port,
      baseUrl: s.baseUrl,
      icon: s.icon,
      iconPreset: s.iconPreset,
      defaultEffort: normalizeEffort(s.defaultEffort, "max"),
      defaultServiceTier: normalizeServiceTier(s.defaultServiceTier, null) || "",
      maxContextWindow: s.maxContextWindow !== false,
      reasoningSummary: s.reasoningSummary,
      warmThreadPool: s.warmThreadPool,
      requireCallerKey: s.requireCallerKey,
      accounts: s.accounts.map((a) => ({
        id: a.id,
        key: a.key,
        maskedKey: maskSecret(a.key),
        label: a.label,
        active: a.active,
        concurrencyLimit: a.concurrencyLimit,
        spendLimit: a.spendLimit,
        balance: a.balance,
        createdAt: a.createdAt,
      })),
      models: s.models,
      usageHistory: s.usageHistory.slice(-50),
    }
  }
}
