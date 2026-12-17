import crypto from "node:crypto"
import {
  AEON_CLOUD_BASELINE_TOKENS,
  CLOUD_BUILTIN_NAMESPACES,
  CLOUD_BUILTIN_TOOL_NAMES,
  LOCAL_TOOL_ALIAS_PREFIX,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_TOOL_OUTPUT_CHARS,
  isConversationModel,
  clampEffortForModel,
  getMaxModelContextWindow,
  getModelContextWindow,
  mapThinkingBudgetToEffort,
  normalizeEffort,
  normalizeModelContextWindow,
  normalizeServiceTier,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  isContextWindowExceededError,
  parseEmbeddedUpstreamError,
  truncateTextHeadTail,
} from "./aeon-client.mjs"

export function classifyProtocolError(protocol, err) {
  const embedded = parseEmbeddedUpstreamError(err)
  const rawMsg = embedded?.message || err?.message || String(err || "Upstream error")
  const infoCode = String(err?.codexErrorInfo || "")
    .toLowerCase()
    .replace(/^codex_error_info_string_/, "")
  const explicitStatus = Number(err?.httpStatus || 0)
  const embeddedStatus = Number(embedded?.httpStatus || 0)
  const statusNum =
    explicitStatus >= 400 && explicitStatus < 600
      ? explicitStatus
      : embeddedStatus >= 400 && embeddedStatus < 600
        ? embeddedStatus
        : 0
  const rawType = String(err?.errorType || embedded?.type || "").trim()
  const rawCode = String(err?.errorCode || embedded?.code || "").trim()
  const rawParam = String(err?.param || embedded?.param || "").trim()
  const normalizedParam =
    protocol === "chat" && rawParam === "text.format.schema"
      ? "response_format.json_schema.schema"
      : rawParam
  const retryAfter = err?.retryAfter ? String(err.retryAfter) : ""
  const isContextOverflow = Boolean(err?.contextWindowExceeded || isContextWindowExceededError(err))
  if (isContextOverflow) {
    if (protocol === "anthropic") {
      const msg = /prompt is too long|input is too long/i.test(rawMsg) ? rawMsg : `prompt is too long: ${rawMsg}`
      return {
        httpStatus: 400,
        code: "context_length_exceeded",
        type: "invalid_request_error",
        message: msg,
        retryAfter: "",
        isContextOverflow: true,
      }
    }
    const msg = /context_length_exceeded/i.test(rawMsg) ? rawMsg : `context_length_exceeded: ${rawMsg}`
    return {
      httpStatus: 400,
      code: "context_length_exceeded",
      type: "invalid_request_error",
      ...(normalizedParam ? { param: normalizedParam } : {}),
      message: msg,
      retryAfter: "",
      isContextOverflow: true,
    }
  }
  if (
    statusNum === 429 ||
    infoCode === "ratelimitexceeded" ||
    infoCode === "rate_limit_exceeded" ||
    infoCode === "usagelimitexceeded" ||
    infoCode === "usage_limit_exceeded" ||
    /rate limit exceeded|usage limit exceeded/i.test(rawMsg)
  ) {
    return {
      httpStatus: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      message: rawMsg,
      retryAfter,
      isContextOverflow: false,
    }
  }
  if (statusNum === 401 || err?.signIn === "expired") {
    return {
      httpStatus: 401,
      code: rawCode || "invalid_api_key",
      type: "authentication_error",
      message: rawMsg,
      retryAfter: "",
      isContextOverflow: false,
    }
  }
  if (statusNum === 403) {
    return {
      httpStatus: 403,
      code: rawCode || "permission_denied",
      type: "permission_error",
      message: rawMsg,
      retryAfter: "",
      isContextOverflow: false,
    }
  }
  if (
    statusNum === 503 ||
    infoCode === "serveroverloaded" ||
    infoCode === "server_overloaded" ||
    infoCode === "policycapacityunavailable" ||
    infoCode === "policy_capacity_unavailable" ||
    infoCode === "flexunavailable" ||
    infoCode === "flex_unavailable"
  ) {
    return {
      httpStatus: 503,
      code: "server_overloaded",
      type: "overloaded_error",
      message: rawMsg,
      retryAfter,
      isContextOverflow: false,
    }
  }
  const isInvalidSchema =
    rawCode.toLowerCase() === "invalid_json_schema" ||
    /invalid_json_schema|invalid schema for response_format/i.test(rawMsg)
  const isInvalidRequest =
    isInvalidSchema ||
    statusNum === 400 ||
    statusNum === 422 ||
    rawType.toLowerCase() === "invalid_request_error" ||
    infoCode === "badrequest" ||
    infoCode === "bad_request" ||
    infoCode === "invalid_argument"
  if (isInvalidRequest) {
    const httpStatus = statusNum >= 400 && statusNum < 500 ? statusNum : 400
    const code = rawCode || (isInvalidSchema ? "invalid_json_schema" : "invalid_request_error")
    return {
      httpStatus,
      code,
      type: "invalid_request_error",
      ...(normalizedParam ? { param: normalizedParam } : {}),
      message: rawMsg,
      retryAfter: "",
      isContextOverflow: false,
    }
  }
  const httpStatus = statusNum >= 400 && statusNum < 600 ? statusNum : 502
  const isClientErr = httpStatus >= 400 && httpStatus < 500
  return {
    httpStatus,
    code: rawCode || (isClientErr ? "invalid_request_error" : "server_error"),
    type:
      rawType ||
      (isClientErr
        ? "invalid_request_error"
        : protocol === "anthropic"
          ? "api_error"
          : "server_error"),
    ...(normalizedParam ? { param: normalizedParam } : {}),
    message: rawMsg,
    retryAfter,
    isContextOverflow: false,
  }
}

export function buildProtocolErrorResponse(protocol, err) {
  const info = classifyProtocolError(protocol, err)
  const headers = {}
  if (info.retryAfter) headers["Retry-After"] = info.retryAfter
  if (protocol === "anthropic") {
    return Response.json(
      { type: "error", error: { type: info.type, message: info.message } },
      { status: info.httpStatus, headers },
    )
  }
  return Response.json(
    {
      error: {
        message: info.message,
        type: info.type,
        code: info.code,
        ...(info.param ? { param: info.param } : {}),
      },
    },
    { status: info.httpStatus, headers },
  )
}

const VALID_JSON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
])

const STRICT_UNSUPPORTED_KEYWORDS = [
  "oneOf",
  "not",
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "if",
  "then",
  "else",
  "propertyNames",
  "unevaluatedProperties",
  "minProperties",
  "maxProperties",
]

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v))
}

function formatSchemaContext(pathParts) {
  if (!pathParts.length) return "()"
  return `(${pathParts.map((p) => `'${String(p)}'`).join(", ")}${pathParts.length === 1 ? "," : ""})`
}

export function validateBasicJsonSchema(schema, name = "json_schema", param = "text.format.schema") {
  if (!isPlainObject(schema)) {
    return {
      valid: false,
      param,
      code: "invalid_json_schema",
      message: `Invalid schema for response_format '${name}': 'schema' is required to be a JSON object.`,
    }
  }

  const seen = new WeakSet()
  const walk = (node, pathParts, depth) => {
    if (depth > 64) {
      return `In context=${formatSchemaContext(pathParts)}, schema nesting depth exceeded limit.`
    }
    if (!isPlainObject(node)) {
      return `In context=${formatSchemaContext(pathParts)}, schema node must be a JSON object.`
    }
    if (seen.has(node)) return null
    seen.add(node)

    if (node.type !== undefined) {
      if (typeof node.type === "string") {
        if (!VALID_JSON_SCHEMA_TYPES.has(node.type)) {
          return `In context=${formatSchemaContext(pathParts)}, invalid schema keyword: unknown type '${node.type}'.`
        }
      } else if (Array.isArray(node.type)) {
        if (node.type.length === 0) {
          return `In context=${formatSchemaContext(pathParts)}, 'type' array must not be empty.`
        }
        for (const t of node.type) {
          if (typeof t !== "string" || !VALID_JSON_SCHEMA_TYPES.has(t)) {
            return `In context=${formatSchemaContext(pathParts)}, invalid schema keyword: unknown type '${String(t)}'.`
          }
        }
      } else {
        return `In context=${formatSchemaContext(pathParts)}, 'type' must be a string or array of strings.`
      }
    }

    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        return `In context=${formatSchemaContext(pathParts)}, 'properties' must be an object.`
      }
      for (const [key, propSchema] of Object.entries(node.properties)) {
        if (typeof propSchema === "boolean") continue
        const err = walk(propSchema, [...pathParts, "properties", key], depth + 1)
        if (err) return err
      }
    }

    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((k) => typeof k !== "string")) {
        return `In context=${formatSchemaContext(pathParts)}, 'required' must be an array of strings.`
      }
    }

    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
      const err = walk(node.additionalProperties, [...pathParts, "additionalProperties"], depth + 1)
      if (err) return err
    }

    if (node.items !== undefined && typeof node.items !== "boolean") {
      if (Array.isArray(node.items)) {
        for (let i = 0; i < node.items.length; i++) {
          if (typeof node.items[i] === "boolean") continue
          const err = walk(node.items[i], [...pathParts, "items", String(i)], depth + 1)
          if (err) return err
        }
      } else {
        const err = walk(node.items, [...pathParts, "items"], depth + 1)
        if (err) return err
      }
    }

    if (node.prefixItems !== undefined) {
      if (!Array.isArray(node.prefixItems)) {
        return `In context=${formatSchemaContext(pathParts)}, 'prefixItems' must be an array.`
      }
      for (let i = 0; i < node.prefixItems.length; i++) {
        if (typeof node.prefixItems[i] === "boolean") continue
        const err = walk(node.prefixItems[i], [...pathParts, "prefixItems", String(i)], depth + 1)
        if (err) return err
      }
    }

    for (const kw of ["anyOf", "oneOf", "allOf"]) {
      if (node[kw] !== undefined) {
        if (!Array.isArray(node[kw]) || node[kw].length === 0) {
          return `In context=${formatSchemaContext(pathParts)}, '${kw}' must be a non-empty array.`
        }
        for (let i = 0; i < node[kw].length; i++) {
          if (typeof node[kw][i] === "boolean") continue
          const err = walk(node[kw][i], [...pathParts, kw, String(i)], depth + 1)
          if (err) return err
        }
      }
    }

    for (const defsKey of ["$defs", "definitions"]) {
      if (node[defsKey] !== undefined) {
        if (!isPlainObject(node[defsKey])) {
          return `In context=${formatSchemaContext(pathParts)}, '${defsKey}' must be an object.`
        }
        for (const [defName, defSchema] of Object.entries(node[defsKey])) {
          if (typeof defSchema === "boolean") continue
          const err = walk(defSchema, [...pathParts, defsKey, defName], depth + 1)
          if (err) return err
        }
      }
    }

    return null
  }

  const errMsg = walk(schema, [], 0)
  if (errMsg) {
    return {
      valid: false,
      param,
      code: "invalid_json_schema",
      message: `Invalid schema for response_format '${name}': ${errMsg}`,
    }
  }
  return { valid: true }
}

/**
 * Checks whether a valid JSON Schema already satisfies Codex Cloud / OpenAI strict
 * AddUserMessage.outputSchema rules (root object, additionalProperties: false, and
 * every key in properties listed in required at every nested level).
 */
export function isStrictCompatibleJsonSchema(schema) {
  if (!isPlainObject(schema)) return false
  if (schema.type !== "object") return false

  const seen = new WeakSet()
  const check = (node, depth) => {
    if (depth > 64 || !isPlainObject(node)) return false
    if (seen.has(node)) return true
    seen.add(node)

    for (const kw of STRICT_UNSUPPORTED_KEYWORDS) {
      if (node[kw] !== undefined) return false
    }

    const isObjectType =
      node.type === "object" ||
      (Array.isArray(node.type) && node.type.includes("object")) ||
      node.properties !== undefined

    if (isObjectType) {
      if (node.additionalProperties !== false) return false
      if (isPlainObject(node.properties)) {
        const propKeys = Object.keys(node.properties)
        if (!Array.isArray(node.required)) return false
        const reqSet = new Set(node.required)
        for (const k of propKeys) {
          if (!reqSet.has(k)) return false
        }
        for (const k of reqSet) {
          if (!(k in node.properties)) return false
        }
        for (const propSchema of Object.values(node.properties)) {
          if (!check(propSchema, depth + 1)) return false
        }
      } else if (node.required !== undefined && (!Array.isArray(node.required) || node.required.length > 0)) {
        return false
      }
    }

    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        for (const item of node.items) {
          if (!check(item, depth + 1)) return false
        }
      } else if (!check(node.items, depth + 1)) {
        return false
      }
    }

    if (Array.isArray(node.prefixItems)) {
      for (const item of node.prefixItems) {
        if (!check(item, depth + 1)) return false
      }
    }

    for (const kw of ["anyOf", "allOf"]) {
      if (Array.isArray(node[kw])) {
        for (const branch of node[kw]) {
          if (!check(branch, depth + 1)) return false
        }
      }
    }

    for (const defsKey of ["$defs", "definitions"]) {
      if (isPlainObject(node[defsKey])) {
        for (const defSchema of Object.values(node[defsKey])) {
          if (!check(defSchema, depth + 1)) return false
        }
      }
    }

    return true
  }

  return check(schema, 0)
}

function buildNonStrictSchemaDirective(name, schema) {
  const label = name ? ` ("${name}")` : ""
  return (
    `[Output Format Requirement${label}]\n` +
    `Respond with ONLY a single valid JSON value conforming to the following JSON Schema. ` +
    `Do not wrap the response in markdown code fences or add any prose before or after the JSON. ` +
    `Preserve optional properties as optional: omit properties not listed in "required" unless needed.\n` +
    `JSON Schema:\n${JSON.stringify(schema)}`
  )
}

function appendTurnInputInstruction(items, directive) {
  if (!directive || !Array.isArray(items) || items.length === 0) return items
  const cloned = items.map((item) =>
    item?.text && typeof item.text === "object" ? { ...item, text: { ...item.text } } : item,
  )
  for (let i = cloned.length - 1; i >= 0; i--) {
    if (cloned[i]?.text && typeof cloned[i].text.text === "string") {
      cloned[i].text.text = cloned[i].text.text
        ? `${cloned[i].text.text}\n\n${directive}`
        : directive
      return cloned
    }
  }
  cloned.push({ text: { text: directive } })
  return cloned
}

function maybeLogSchemaDebug(protocol, meta) {
  if (process.env.CODEX_AEON_DEBUG_SCHEMA !== "1" || !meta) return
  try {
    console.error(
      "[codex-aeon][schema]",
      JSON.stringify({
        protocol,
        name: meta.name,
        strict: meta.strict,
        mode: meta.mode,
        incomingSchema: meta.incomingSchema,
        upstreamOutputSchema: meta.upstreamOutputSchema ?? null,
      }),
    )
  } catch {}
}

/**
 * Validate strict schemas locally before routing a request.
 */
export function resolveOutputSchemaConfig(formatObj, { protocol = "responses", paramPath = "text.format.schema" } = {}) {
  if (!formatObj || typeof formatObj !== "object") {
    return { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  }
  const name = typeof formatObj.name === "string" && formatObj.name.trim() ? formatObj.name.trim() : "json_schema"
  const strictExplicit = formatObj.strict === true ? true : formatObj.strict === false ? false : undefined
  const schema = formatObj.schema

  if (!isPlainObject(schema)) {
    const err = {
      httpStatus: 400,
      type: "invalid_request_error",
      code: "invalid_json_schema",
      param: paramPath,
      message: `Invalid schema for response_format '${name}': 'schema' is required to be a JSON object.`,
    }
    maybeLogSchemaDebug(protocol, { name, strict: strictExplicit ?? null, mode: "invalid", incomingSchema: schema ?? null, upstreamOutputSchema: null })
    return { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: err, schemaMeta: null }
  }

  if (strictExplicit === true) {
    if (!isStrictCompatibleJsonSchema(schema)) {
      const outputSchemaError = {
        type: "invalid_request_error", code: "invalid_json_schema", param: paramPath,
        message: `Invalid strict schema '${name}'. Use an object with additionalProperties set to false and all fields required.`,
      }
      return { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError, schemaMeta: null }
    }
    const meta = {
      name,
      strict: true,
      mode: "native_strict",
      incomingSchema: schema,
      upstreamOutputSchema: schema,
    }
    maybeLogSchemaDebug(protocol, meta)
    return {
      outputSchema: schema,
      nonStrictSchemaDirective: null,
      outputSchemaError: null,
      schemaMeta: meta,
    }
  }

  const basic = validateBasicJsonSchema(schema, name, paramPath)
  if (!basic.valid) {
    const err = {
      httpStatus: 400,
      type: "invalid_request_error",
      code: basic.code,
      param: basic.param,
      message: basic.message,
    }
    maybeLogSchemaDebug(protocol, { name, strict: strictExplicit ?? false, mode: "invalid", incomingSchema: schema, upstreamOutputSchema: null })
    return { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: err, schemaMeta: null }
  }

  if (isStrictCompatibleJsonSchema(schema)) {
    const meta = {
      name,
      strict: strictExplicit ?? false,
      mode: "native_strict_compatible",
      incomingSchema: schema,
      upstreamOutputSchema: schema,
    }
    maybeLogSchemaDebug(protocol, meta)
    return {
      outputSchema: schema,
      nonStrictSchemaDirective: null,
      outputSchemaError: null,
      schemaMeta: meta,
    }
  }

  const directive = buildNonStrictSchemaDirective(name, schema)
  const meta = {
    name,
    strict: strictExplicit ?? false,
    mode: "prompt_non_strict",
    incomingSchema: schema,
    upstreamOutputSchema: null,
  }
  maybeLogSchemaDebug(protocol, meta)
  return {
    outputSchema: undefined,
    nonStrictSchemaDirective: directive,
    outputSchemaError: null,
    schemaMeta: meta,
  }
}

function resolveRequestServiceTier(body, defaults = {}) {
  const fallback = normalizeServiceTier(defaults.defaultServiceTier, null)
  const headerTier =
    defaults.headerServiceTier !== undefined && String(defaults.headerServiceTier ?? "").trim() !== ""
      ? normalizeServiceTier(defaults.headerServiceTier, fallback)
      : undefined
  const defaultWithHeader = headerTier !== undefined ? headerTier : fallback

  const rawBodyTier =
    body?.service_tier !== undefined
      ? body.service_tier
      : body?.serviceTier !== undefined
        ? body.serviceTier
        : undefined
  const rawSpeed = body?.speed !== undefined ? body.speed : undefined
  const speedTier =
    typeof rawSpeed === "string" && rawSpeed.trim() !== ""
      ? normalizeServiceTier(rawSpeed, undefined)
      : undefined

  if (rawBodyTier === null) {
    return speedTier !== undefined ? speedTier : null
  }
  if (typeof rawBodyTier === "string") {
    const trimmed = rawBodyTier.trim().toLowerCase()
    if (!trimmed || trimmed === "auto") {
      return speedTier !== undefined ? speedTier : defaultWithHeader
    }
    // When Ultra Fast is the configured default, treat Codex CLI's generic "priority" tier as ultrafast.
    if (fallback === "ultrafast" && trimmed === "priority") {
      return "ultrafast"
    }
    const bodyTier = normalizeServiceTier(trimmed, undefined)
    if (bodyTier !== undefined) {
      // Honor explicit accelerated speed (e.g. Anthropic speed: "fast" injected alongside service_tier: "default").
      if (bodyTier === null && speedTier) return speedTier
      return bodyTier
    }
    return speedTier !== undefined ? speedTier : defaultWithHeader
  }
  if (speedTier !== undefined) return speedTier
  return defaultWithHeader
}

const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

function buildFreeformInputSchema(name, format) {
  const syntaxHint =
    format && typeof format === "object" && format.syntax
      ? ` Format syntax: ${String(format.syntax)}.`
      : ""
  return {
    type: "object",
    properties: {
      input: {
        type: "string",
        description: `Full raw freeform input string for \`${name}\`.${syntaxHint}`,
      },
    },
    required: ["input"],
  }
}

function buildAliasedToolName(name) {
  return CLOUD_BUILTIN_TOOL_NAMES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name
}

function buildAliasedNamespaceName(name) {
  return CLOUD_BUILTIN_NAMESPACES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name
}

export function normalizeDynamicTools(rawTools, toolChoice) {
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return { dynamicTools: [], toolChoiceHint: "", toolMetaMap: new Map(), aliasedPairs: [] }
  }
  const dynamicTools = []
  const toolMetaMap = new Map() // wireKey ("name" or "ns::name") -> { originalName, originalNamespace, kind: "function"|"custom" }
  const aliasedPairs = [] // { original, aliased, kind }
  const seenTop = new Set()

  const normalizeSingleTool = (t, { namespace = "", wireNamespace = "" } = {}) => {
    if (!t || typeof t !== "object") return null
    let originalName = ""
    let description = ""
    let schema = null
    let deferLoading = false
    let kind = "function"

    if (t.type === "function" && t.function && typeof t.function === "object") {
      originalName = String(t.function.name || "").trim()
      description = String(t.function.description || "")
      schema = t.function.parameters
      deferLoading = Boolean(t.defer_loading || t.function.defer_loading)
    } else if (t.type === "function" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
    } else if (t.type === "custom" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      kind = "custom"
      schema =
        t.parameters && typeof t.parameters === "object"
          ? t.parameters
          : t.input_schema && typeof t.input_schema === "object"
            ? t.input_schema
            : buildFreeformInputSchema(originalName, t.format)
      deferLoading = Boolean(t.defer_loading)
      if (!description.toLowerCase().includes("`input`")) {
        description = `${description ? `${description}\n` : ""}Pass the full raw freeform payload in the \`input\` string field.`
      }
    } else if (typeof t.name === "string" && (t.input_schema || t.parameters || !t.type)) {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.input_schema || t.parameters
      deferLoading = Boolean(t.defer_loading)
    } else {
      return null
    }

    if (!originalName) return null

    const wireName = namespace ? originalName : buildAliasedToolName(originalName)
    const isAliased = wireName !== originalName || wireNamespace !== namespace
    if (isAliased) {
      const displayOrig = namespace ? `${namespace}.${originalName}` : originalName
      const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
      description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOrig}] ${description}`.trim()
      aliasedPairs.push({ original: displayOrig, aliased: displayAlias, kind })
    }

    const inputSchema =
      schema && typeof schema === "object" && !Array.isArray(schema)
        ? schema
        : { type: "object", properties: {} }

    const meta = {
      originalName,
      originalNamespace: namespace,
      kind,
    }
    if (wireNamespace) {
      toolMetaMap.set(`${wireNamespace}::${wireName}`, meta)
    } else {
      toolMetaMap.set(wireName, meta)
    }
    // Also map original name in case upstream invokes it under the same identifier.
    if (!toolMetaMap.has(originalName)) {
      toolMetaMap.set(originalName, meta)
    }

    const fnSpec = {
      name: wireName,
      description,
      inputSchema,
    }
    if (deferLoading) fnSpec.deferLoading = true
    return { function: fnSpec, wireName }
  }

  let imageGenToolSpec = null
  if (Array.isArray(rawTools)) {
    for (const t of rawTools) {
      if (!t || typeof t !== "object") continue
      if (t.type === "image_generation") {
        // Reserved image tools are not client functions.
        imageGenToolSpec = {
          size: typeof t.size === "string" ? t.size.trim() : "",
          quality: typeof t.quality === "string" ? t.quality.trim() : "",
          background: typeof t.background === "string" ? t.background.trim() : "",
          outputFormat: typeof t.output_format === "string" ? t.output_format.trim() : "",
        }
        continue
      }
      if (t.type === "namespace" && typeof t.name === "string" && Array.isArray(t.tools)) {
        const origNs = t.name.trim()
        if (!origNs) continue
        const wireNs = buildAliasedNamespaceName(origNs)
        const nsTools = []
        const seenChild = new Set()
        for (const child of t.tools) {
          const norm = normalizeSingleTool(child, { namespace: origNs, wireNamespace: wireNs })
          if (!norm || seenChild.has(norm.wireName)) continue
          seenChild.add(norm.wireName)
          nsTools.push({ function: norm.function })
        }
        if (nsTools.length > 0 && !seenTop.has(`ns:${wireNs}`)) {
          seenTop.add(`ns:${wireNs}`)
          dynamicTools.push({
            namespace: {
              name: wireNs,
              description: String(t.description || ""),
              tools: { values: nsTools },
            },
          })
        }
        continue
      }

      const norm = normalizeSingleTool(t)
      if (!norm || seenTop.has(norm.wireName)) continue
      seenTop.add(norm.wireName)
      dynamicTools.push({ function: norm.function })
    }
  }

  const hintLines = []
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((p) => (p.kind === "custom" ? `- \`${p.original}\` -> call \`${p.aliased}({ input: "<raw payload>" })\`` : `- \`${p.original}\` -> call \`${p.aliased}(...)\``))
      .join("\n")
    hintLines.push(
      [
        "CRITICAL LOCAL EXECUTION TOOL ROUTING:",
        "The unprefixed built-in cloud sandbox tools have NO execution environment attached and always fail with \"No execution environment\".",
        "You ARE directly connected to the user's local machine through these aliased host tools—ALWAYS call them instead of the unprefixed cloud built-ins:",
        mappings,
        "Never claim that no local execution environment is connected; invoke the `local__*` tool directly to read, write, edit files, or run commands.",
      ].join("\n"),
    )
  }

  if (imageGenToolSpec) {
    const prefs = []
    if (imageGenToolSpec.size && imageGenToolSpec.size !== "auto") prefs.push(`size=${imageGenToolSpec.size}`)
    if (imageGenToolSpec.quality && imageGenToolSpec.quality !== "auto") prefs.push(`quality=${imageGenToolSpec.quality}`)
    if (imageGenToolSpec.background && imageGenToolSpec.background !== "auto") prefs.push(`background=${imageGenToolSpec.background}`)
    if (toolChoice?.type === "image_generation") {
      hintLines.push(
        `You must call your built-in image generation tool to fulfill this request${prefs.length ? ` (${prefs.join(", ")})` : ""}.`,
      )
    } else if (prefs.length > 0) {
      hintLines.push(`When generating images with your built-in image generation tool, prefer: ${prefs.join(", ")}.`)
    }
  }

  if (dynamicTools.length > 0 && toolChoice) {
    if (toolChoice === "required" || toolChoice?.type === "any") {
      hintLines.push("You must call at least one of the provided tools to fulfill this request.")
    } else if (toolChoice?.type === "function" && (toolChoice.function?.name || toolChoice.name)) {
      const orig = String(toolChoice.function?.name || toolChoice.name).trim()
      const target = buildAliasedToolName(orig)
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    } else if (toolChoice?.type === "custom" && toolChoice.name) {
      const target = buildAliasedToolName(String(toolChoice.name).trim())
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    } else if (toolChoice?.type === "tool" && toolChoice.name) {
      const target = buildAliasedToolName(String(toolChoice.name).trim())
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    }
  }

  return {
    dynamicTools,
    toolChoiceHint: hintLines.join("\n\n"),
    toolMetaMap,
    aliasedPairs,
  }
}

function splitInstructions(sysParts, devParts, hasTools, toolChoiceHint) {
  const sysText = sysParts.filter(Boolean).join("\n\n").trim()
  const devList = [...devParts.filter(Boolean)]
  if (toolChoiceHint) devList.push(toolChoiceHint)
  const devText = devList.join("\n\n").trim()

  let baseInstructions = sysText || undefined
  let developerInstructions = devText || undefined
  if (!baseInstructions && hasTools) {
    baseInstructions = developerInstructions || DEFAULT_TOOL_BASE_INSTRUCTIONS
    if (baseInstructions === developerInstructions) {
      developerInstructions = undefined
    }
  }
  return { baseInstructions, developerInstructions }
}

function hashText(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 20)
}

function computeConfigFingerprint({ model, serviceTier, modelContextWindow, baseInstructions, developerInstructions, dynamicTools }) {
  const toolSig = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? hashText(JSON.stringify(dynamicTools)) : ""
  return hashText(`${model}\0${serviceTier || ""}\0${modelContextWindow || ""}\0${baseInstructions || ""}\0${developerInstructions || ""}\0${toolSig}`)
}

function serializeTurnForHash(t) {
  const imgSig =
    Array.isArray(t.images) && t.images.length > 0
      ? hashText(t.images.map((im) => im?.image?.image?.url || "").join("\0"))
      : "0"
  return `${t.role}:${String(t.text || "").trim()}:${imgSig}`
}

function computeTurnChainInfo({ turns, configFingerprint, hasTrailingToolResults }) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  const fullFingerprint = hashText(`${configFingerprint}\0${filtered.map(serializeTurnForHash).join("\u001f")}`)

  if (hasTrailingToolResults || filtered.length < 2) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  let lastAssistantIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i].role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === filtered.length - 1) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const trailing = filtered.slice(lastAssistantIdx + 1)
  if (!trailing.every((t) => t.role === "user")) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const prior = filtered.slice(0, lastAssistantIdx + 1)
  const conversationPrefixHash = hashText(`${configFingerprint}\0${prior.map(serializeTurnForHash).join("\u001f")}`)
  const latestTexts = trailing.map((t) => t.text).filter(Boolean)
  const latestImages = trailing.flatMap((t) => t.images || [])
  const latestInputItems = []
  if (latestTexts.length > 0) latestInputItems.push({ text: { text: latestTexts.join("\n\n") } })
  for (const img of latestImages) latestInputItems.push(img)

  return {
    conversationPrefixHash,
    latestInputItems: latestInputItems.length ? latestInputItems : null,
    configFingerprint,
    filteredTurns: filtered,
    fullFingerprint,
  }
}

const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{512,}/g

function stripDataImageUris(str) {
  if (typeof str !== "string" || !str.includes("data:image/")) return String(str ?? "")
  return str.replace(DATA_IMAGE_URI_RE, "[image omitted]")
}

function sanitizeToolObjectForText(val, depth = 0) {
  if (val === null || val === undefined) return val
  if (typeof val === "string") return stripDataImageUris(val)
  if (typeof val !== "object") return val
  if (depth >= 6) return "[nested object]"
  if (Array.isArray(val)) return val.map((item) => sanitizeToolObjectForText(item, depth + 1))
  if (val.type === "image" && val.source?.type === "base64") return "[image omitted]"
  if (val.type === "image_url" || val.type === "input_image") return "[image omitted]"
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    if (
      typeof v === "string" &&
      v.length > 1024 &&
      /^(data|base64|image_base64|b64_json|image_data)$/i.test(k) &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))
    ) {
      out[k] = "[base64 image omitted]"
    } else {
      out[k] = sanitizeToolObjectForText(v, depth + 1)
    }
  }
  return out
}

export function extractToolOutputText(raw, maxChars = MAX_TOOL_OUTPUT_CHARS) {
  if (raw === null || raw === undefined) return ""
  if (typeof raw === "string") {
    return truncateTextHeadTail(stripDataImageUris(raw), maxChars)
  }
  if (Array.isArray(raw)) {
    const parts = []
    for (const part of raw) {
      if (part === null || part === undefined) continue
      if (typeof part === "string") {
        parts.push(stripDataImageUris(part))
      } else if (
        typeof part.text === "string" &&
        (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")
      ) {
        parts.push(stripDataImageUris(part.text))
      } else if (
        part.type === "image_url" ||
        part.type === "input_image" ||
        (part.type === "image" && (part.source?.type === "base64" || part.source?.data || part.image_url))
      ) {
        parts.push("[image omitted]")
      } else {
        parts.push(JSON.stringify(sanitizeToolObjectForText(part)))
      }
    }
    return truncateTextHeadTail(parts.join("\n"), maxChars)
  }
  if (typeof raw === "object") {
    if (
      raw.type === "image_url" ||
      raw.type === "input_image" ||
      (raw.type === "image" && (raw.source?.type === "base64" || raw.source?.data || raw.image_url))
    ) {
      return "[image omitted]"
    }
    return truncateTextHeadTail(JSON.stringify(sanitizeToolObjectForText(raw)), maxChars)
  }
  return truncateTextHeadTail(String(raw), maxChars)
}

export function computeHistoryCharBudget({
  model,
  observedContextWindow = 0,
  baseInstructions = "",
  developerInstructions = "",
  dynamicTools = [],
}) {
  const effectiveCtx =
    Number(observedContextWindow || 0) > 0
      ? Number(observedContextWindow)
      : Math.floor(getModelContextWindow(model) * 0.95)
  const toolsChars = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? JSON.stringify(dynamicTools).length : 0
  const overheadChars =
    String(baseInstructions || "").length + String(developerInstructions || "").length + toolsChars
  const overheadTokens = Math.ceil(overheadChars / 3.5)
  const outputReserve = Math.min(24000, Math.floor(effectiveCtx * 0.1))
  const availableTokens = Math.max(8000, effectiveCtx - AEON_CLOUD_BASELINE_TOKENS - overheadTokens - outputReserve)
  return Math.floor(availableTokens * 3.5)
}

function estimatePayloadChars(val) {
  if (val === null || val === undefined) return 0
  if (typeof val === "string") return val.length
  if (Array.isArray(val)) {
    let total = 0
    for (const item of val) total += estimatePayloadChars(item)
    return total
  }
  if (typeof val === "object") {
    if (val.text && typeof val.text === "object" && typeof val.text.text === "string") {
      return val.text.text.length
    }
    if (val.image || val.type === "image" || val.type === "input_image" || val.type === "image_url") {
      return 3200 // ~800 image tokens conservative estimate
    }
    try {
      return JSON.stringify(val).length
    } catch {
      return 0
    }
  }
  return String(val).length
}

function estimatePromptTokens({ baseInstructions, developerInstructions, dynamicTools, inputItems }) {
  const baseChars =
    String(baseInstructions || "").length +
    String(developerInstructions || "").length +
    (Array.isArray(dynamicTools) && dynamicTools.length > 0 ? JSON.stringify(dynamicTools).length : 0) +
    estimatePayloadChars(inputItems)
  return AEON_CLOUD_BASELINE_TOKENS + Math.ceil(baseChars / 4)
}

function estimateToolResultsDeltaTokens(toolResults) {
  if (!Array.isArray(toolResults) || toolResults.length === 0) return 0
  let chars = 0
  for (const r of toolResults) {
    chars += estimatePayloadChars(r?.content) + 32
  }
  return Math.ceil(chars / 4)
}

function extractTextAndImages(content) {
  const texts = []
  const images = []
  if (typeof content === "string") {
    if (content) texts.push(content)
    return { text: texts.join("\n"), images }
  }
  if (!Array.isArray(content)) return { text: "", images }
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      texts.push(part)
      continue
    }
    if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || !part.type)) {
      texts.push(part.text)
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "input_image" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
      const mt = part.source.media_type || "image/png"
      images.push({ image: { image: { url: `data:${mt};base64,${part.source.data}` } } })
    } else if (part.type === "compaction") {
      const compVal = part.content ?? part.summary ?? part.text
      if (typeof compVal === "string" && compVal.trim()) {
        texts.push(compVal.trim())
      } else if (Array.isArray(compVal)) {
        const nested = extractTextAndImages(compVal)
        if (nested.text.trim()) texts.push(nested.text.trim())
      }
    } else if (part.type === "tool_use") {
      texts.push(`[Tool Call ${part.name || "tool"}]: ${JSON.stringify(part.input ?? {})}`)
    } else if (part.type === "tool_result") {
      const inner = extractToolOutputText(part.content ?? "")
      texts.push(`[Tool Result ${part.tool_use_id || ""}]: ${inner}`)
    }
  }
  return { text: texts.join("\n"), images }
}

export function formatConversationToInput(turns, opts = {}) {
  const maxChars = typeof opts === "object" && opts ? Number(opts.maxChars || 0) : 0
  let filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  if (filtered.length === 0) {
    return [{ text: { text: "Hello" } }]
  }

  if (maxChars > 0) {
    const sumChars = (arr) => arr.reduce((acc, t) => acc + (t.text ? t.text.length : 0), 0)
    if (sumChars(filtered) > maxChars) {
      const working = filtered.map((t) => ({ ...t }))
      // Pass 1: compact older tool outputs (outside the last 6 turns) before dropping any turns.
      const protectedStart = Math.max(0, working.length - 6)
      for (let i = 0; i < protectedStart; i++) {
        if (working[i].role === "tool" && working[i].text && working[i].text.length > 2000) {
          working[i].text = truncateTextHeadTail(working[i].text, 1500)
        }
      }

      if (sumChars(working) <= maxChars) {
        filtered = working
      } else if (working.length > 2) {
        // Pass 2: preserve Turn 0 + most recent turns within budget, with an explicit omission marker.
        const first = { ...working[0] }
        const firstCap = Math.max(2000, Math.floor(maxChars * 0.25))
        if (first.text && first.text.length > firstCap) {
          first.text = truncateTextHeadTail(first.text, firstCap)
        }
        const markerReserve = 120
        let remaining = Math.max(1000, maxChars - (first.text?.length || 0) - markerReserve)
        const keptTail = []
        for (let i = working.length - 1; i >= 1; i--) {
          const item = { ...working[i] }
          const len = item.text?.length || 0
          if (keptTail.length === 0) {
            if (len > remaining) {
              item.text = truncateTextHeadTail(item.text, remaining)
            }
            remaining = Math.max(0, remaining - (item.text?.length || 0))
            keptTail.unshift(item)
            continue
          }
          if (len <= remaining) {
            remaining -= len
            keptTail.unshift(item)
          } else {
            break
          }
        }
        const skipped = working.length - 1 - keptTail.length
        filtered = skipped > 0
          ? [
              first,
              {
                role: "user",
                text: `[Earlier conversation history omitted to fit model context window: ${skipped} turn(s) skipped]`,
                images: [],
              },
              ...keptTail,
            ]
          : [first, ...keptTail]
      } else {
        // Pass 3: 1-2 turns still exceed maxChars — cap oversized turn texts proportionally.
        const perTurnCap = Math.max(2000, Math.floor(maxChars / working.length))
        for (const t of working) {
          if (t.text && t.text.length > perTurnCap) {
            t.text = truncateTextHeadTail(t.text, perTurnCap)
          }
        }
        filtered = working
      }
    }
  }

  // Single user turn: send text and attached images directly.
  if (filtered.length === 1 && filtered[0].role === "user") {
    const last = filtered[0]
    const items = []
    if (last.text) items.push({ text: { text: last.text } })
    for (const img of last.images || []) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // If all turns are user messages (e.g. DSH's [user_prompt, system-reminder, skills, timestamp]),
  // concatenate them cleanly without injecting synthetic "User:" prefixes.
  if (filtered.every((t) => t.role === "user")) {
    const texts = filtered.map((t) => t.text).filter(Boolean)
    const images = filtered.flatMap((t) => t.images || [])
    const items = []
    if (texts.length > 0) items.push({ text: { text: texts.join("\n\n") } })
    for (const img of images) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // Multi-turn stateless request: serialize conversation history cleanly into a single user turn
  // while preserving attached images from the latest user turn.
  const lines = []
  const images = []
  for (let i = 0; i < filtered.length; i++) {
    const t = filtered[i]
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User"
    if (t.text) lines.push(`${label}:\n${t.text}`)
    if (i === filtered.length - 1 && t.images?.length) {
      images.push(...t.images)
    }
  }
  const items = [{ text: { text: lines.join("\n\n") } }, ...images]
  return items
}

function resolveRequestContextWindow(model, defaults = {}) {
  const defWin = normalizeModelContextWindow(defaults.modelContextWindow, null)
  const hdrWin = normalizeModelContextWindow(defaults.headerContextWindow, defWin)
  if (!hdrWin) return null
  return Math.min(hdrWin, getMaxModelContextWindow(model))
}

function resolveRequestEffort(rawBodyEffort, defaults = {}) {
  const defaultEff = normalizeEffort(defaults.defaultEffort, "medium")
  const headerEff = defaults.headerEffort ? normalizeEffort(defaults.headerEffort, defaultEff) : defaultEff
  return rawBodyEffort ? normalizeEffort(rawBodyEffort, headerEff) : headerEff
}

export function resolveResponsesEffort(body, defaults = {}) {
  const explicitEffort = body?.reasoning?.effort || body?.reasoning_effort || body?.effort
  return {
    effort: resolveRequestEffort(explicitEffort, defaults),
    explicitEffort: Boolean(explicitEffort || defaults.headerEffort),
  }
}

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const { effort, explicitEffort } = resolveResponsesEffort(body, defaults)
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true
  const previousResponseId = typeof body?.previous_response_id === "string" ? body.previous_response_id.trim() : ""

  // Newer Codex clients send tools as an `additional_tools` input item instead of top-level `tools`.
  const inputArr = Array.isArray(body?.input) ? body.input : []
  const extraTools = inputArr.flatMap((item) =>
    item && item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : [],
  )
  const rawTools = extraTools.length > 0 ? [...(Array.isArray(body?.tools) ? body.tools : []), ...extraTools] : body?.tools
  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(rawTools, body?.tool_choice)
  const sysParts = []
  const devParts = []
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    sysParts.push(body.instructions.trim())
  }

  const turns = []
  const toolResults = []
  let seenNonInstructionTurn = false
  const input = body?.input
  if (typeof input === "string") {
    seenNonInstructionTurn = true
    turns.push({ role: "user", text: input, images: [] })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue
      if (typeof item === "string") {
        seenNonInstructionTurn = true
        turns.push({ role: "user", text: item, images: [] })
        continue
      }
      if (item.type === "function_call") {
        seenNonInstructionTurn = true
        turns.push({ role: "assistant", text: `[Function Call ${item.name}]: ${item.arguments || "{}"}`, images: [] })
        continue
      }
      if (item.type === "custom_tool_call") {
        seenNonInstructionTurn = true
        turns.push({ role: "assistant", text: `[Custom Tool Call ${item.name}]: ${item.input || ""}`, images: [] })
        continue
      }
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        seenNonInstructionTurn = true
        const outStr = extractToolOutputText(item.output ?? "")
        turns.push({ role: "tool", text: `[Tool Output ${item.call_id || ""}]: ${outStr}`, images: [] })
        continue
      }
      if (item.type === "reasoning" || item.type === "item_reference" || item.type === "compaction_trigger") {
        continue
      }
      if (item.type === "image_generation_call") {
        const rp = typeof item.revised_prompt === "string" ? item.revised_prompt.trim() : ""
        if (rp) {
          seenNonInstructionTurn = true
          turns.push({ role: "assistant", text: `[Generated Image]: ${rp}`, images: [] })
        }
        continue
      }
      if (item.type === "compaction") {
        const compVal = item.summary ?? item.content ?? item.text
        if (typeof compVal === "string" && compVal.trim()) {
          seenNonInstructionTurn = true
          turns.push({ role: "assistant", text: compVal.trim(), images: [] })
        } else if (Array.isArray(compVal)) {
          const nested = extractTextAndImages(compVal)
          if (nested.text.trim()) {
            seenNonInstructionTurn = true
            turns.push({ role: "assistant", text: nested.text.trim(), images: [] })
          }
        }
        continue
      }
      if (item.type === "input_text" || item.type === "input_image") {
        seenNonInstructionTurn = true
        const { text, images } = extractTextAndImages([item])
        turns.push({ role: "user", text, images })
        continue
      }
      const role = String(item.role || "user").toLowerCase()
      const { text, images } = extractTextAndImages(item.content)
      if (role === "system") {
        if (text.trim()) sysParts.push(text.trim())
      } else if (role === "developer") {
        if (!seenNonInstructionTurn) {
          if (text.trim()) devParts.push(text.trim())
        } else if (text.trim() || images.length > 0) {
          // Mid-conversation / trailing developer notes stay in turns so they do not thrash
          // configFingerprint or duplicate across developerInstructions + trailingNotes.
          turns.push({ role: "user", text, images })
        }
      } else {
        seenNonInstructionTurn = true
        turns.push({ role, text: role === "assistant" ? stripDataImageUris(text) : text, images })
      }
    }
    // Extract contiguous trailing function_call_output / custom_tool_call_output items for live RespondServerRequest
    // continuation, tolerating trailing user/developer reminder items (including images) appended by agent harnesses.
    const trailingNotes = []
    const trailingImages = []
    let scanIdx = input.length - 1
    while (scanIdx >= 0) {
      const item = input[scanIdx]
      if (!item || typeof item !== "object") break
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output") break
      if (item.type === "reasoning" || item.type === "item_reference") {
        scanIdx--
        continue
      }
      const role = String(item.role || "").toLowerCase()
      if ((role === "user" || role === "developer") && (!item.type || item.type === "message")) {
        const { text, images } = extractTextAndImages(item.content)
        if (text.trim()) trailingNotes.unshift(text.trim())
        if (images.length > 0) trailingImages.unshift(...images)
        scanIdx--
        continue
      }
      break
    }
    for (let i = scanIdx; i >= 0; i--) {
      const item = input[i]
      if (item && typeof item === "object" && (item.type === "function_call_output" || item.type === "custom_tool_call_output")) {
        toolResults.unshift({
          callId: String(item.call_id || ""),
          content: item.output ?? "",
          isError: false,
        })
      } else {
        break
      }
    }
    if (toolResults.length > 0 && (trailingNotes.length > 0 || trailingImages.length > 0)) {
      const lastRes = toolResults[toolResults.length - 1]
      const extraParts = []
      if (trailingNotes.length > 0) extraParts.push({ type: "text", text: `\n\n${trailingNotes.join("\n")}` })
      for (const img of trailingImages) {
        const url = img?.image?.image?.url
        if (url) extraParts.push({ type: "input_image", image_url: url })
      }
      if (trailingImages.length === 0 && typeof lastRes.content === "string") {
        lastRes.content += extraParts[0].text
      } else if (Array.isArray(lastRes.content)) {
        lastRes.content = [...lastRes.content, ...extraParts]
      } else {
        const baseText = typeof lastRes.content === "string" ? lastRes.content : JSON.stringify(lastRes.content ?? "")
        lastRes.content = [{ type: "text", text: baseText }, ...extraParts]
      }
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const schemaConfig =
    body?.text?.format?.type === "json_schema"
      ? resolveOutputSchemaConfig(body.text.format, {
          protocol: "responses",
          paramPath: "text.format.schema",
        })
      : { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  const outputSchema = schemaConfig.outputSchema
  const nonStrictSchemaDirective = schemaConfig.nonStrictSchemaDirective
  const outputSchemaError = schemaConfig.outputSchemaError

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  const effectiveContextHint =
    defaults.observedContextWindow || (modelContextWindow ? Math.floor(modelContextWindow * 0.95) : 0)
  const historyMaxChars = computeHistoryCharBudget({
    model,
    observedContextWindow: effectiveContextHint,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const baseInputItems = formatConversationToInput(turns, { maxChars: historyMaxChars })
  const inputItems = nonStrictSchemaDirective
    ? appendTurnInputInstruction(baseInputItems, nonStrictSchemaDirective)
    : baseInputItems

  // If a caller sends full multi-turn history alongside previous_response_id, compute delta items
  // after the last assistant turn so chained threads do not re-append the entire history.
  let chainedInputItems = null
  let canReplayFullHistory = true
  if (previousResponseId) {
    let lastAssistantIdx = -1
    for (let i = chainInfo.filteredTurns.length - 1; i >= 0; i--) {
      if (chainInfo.filteredTurns[i].role === "assistant") {
        lastAssistantIdx = i
        break
      }
    }
    if (lastAssistantIdx >= 0) {
      const trailingAfterAssistant = chainInfo.filteredTurns.slice(lastAssistantIdx + 1)
      if (trailingAfterAssistant.length > 0) {
        const rawChained = formatConversationToInput(trailingAfterAssistant, { maxChars: historyMaxChars })
        chainedInputItems = nonStrictSchemaDirective
          ? appendTurnInputInstruction(rawChained, nonStrictSchemaDirective)
          : rawChained
      }
      canReplayFullHistory = true
    } else {
      // Delta-only previous_response_id request (no prior assistant turns): keep all inputItems intact
      // and disable Path 1 standalone history replay fallback.
      canReplayFullHistory = false
    }
  }

  const latestInputItems = previousResponseId
    ? null
    : nonStrictSchemaDirective && Array.isArray(chainInfo.latestInputItems)
      ? appendTurnInputInstruction(chainInfo.latestInputItems, nonStrictSchemaDirective)
      : chainInfo.latestInputItems

  const developerInstructionsHash = developerInstructions ? hashText(developerInstructions) : ""
  const estimatedPromptTokens = estimatePromptTokens({
    baseInstructions,
    developerInstructions,
    dynamicTools,
    inputItems,
  })
  const estimatedDeltaTokens = estimateToolResultsDeltaTokens(toolResults)

  return {
    protocol: "responses",
    model,
    requestedEffort: effort,
    explicitEffort,
    effort: clampEffortForModel(model, effort),
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId,
    baseInstructions,
    developerInstructions,
    developerInstructionsHash,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems,
    chainedInputItems,
    canReplayFullHistory,
    estimatedPromptTokens,
    estimatedDeltaTokens,
    conversationPrefixHash: previousResponseId ? null : chainInfo.conversationPrefixHash,
    latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    outputSchemaError,
    outputSchemaMeta: schemaConfig.schemaMeta,
    reasoningSummary:
      body?.reasoning?.summary === "none" ? false : (defaults.reasoningSummary ?? true),
    includeUsage: true,
  }
}

export function parseChatRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const explicitEffort = body?.reasoning_effort || body?.reasoning?.effort || body?.effort
  const effort = resolveRequestEffort(explicitEffort, defaults)
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true
  const includeUsage = body?.stream_options?.include_usage !== false

  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(body?.tools, body?.tool_choice)
  const sysParts = []
  const devParts = []
  const turns = []
  const toolResults = []
  let seenNonInstructionTurn = false
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content)
    if (role === "system") {
      if (text.trim()) sysParts.push(text.trim())
    } else if (role === "developer") {
      if (!seenNonInstructionTurn) {
        if (text.trim()) devParts.push(text.trim())
      } else if (text.trim() || images.length > 0) {
        turns.push({ role: "user", text, images })
      }
    } else if (role === "tool") {
      seenNonInstructionTurn = true
      const toolText = typeof msg.content === "string" || Array.isArray(msg.content)
        ? extractToolOutputText(msg.content)
        : extractToolOutputText(text || msg.content)
      turns.push({ role: "tool", text: `[Tool ${msg.name || msg.tool_call_id || ""}]: ${toolText}`, images })
    } else {
      seenNonInstructionTurn = true
      let combined = role === "assistant" ? stripDataImageUris(text) : text
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const calls = msg.tool_calls.map((c) => `[Tool Call ${c.function?.name}]: ${c.function?.arguments || "{}"}`).join("\n")
        combined = combined ? `${combined}\n${calls}` : calls
      }
      turns.push({ role, text: combined, images })
    }
  }

  // Extract contiguous trailing role="tool" messages for live RespondServerRequest continuation,
  // tolerating trailing user/developer reminder notes (including images) appended after tool outputs.
  const trailingNotes = []
  const trailingImages = []
  let scanIdx = messages.length - 1
  while (scanIdx >= 0) {
    const msg = messages[scanIdx]
    const role = String(msg?.role || "").toLowerCase()
    if (role === "tool") break
    if (role === "user" || role === "developer") {
      const { text, images } = extractTextAndImages(msg.content)
      if (text.trim()) trailingNotes.unshift(text.trim())
      if (images.length > 0) trailingImages.unshift(...images)
      scanIdx--
      continue
    }
    break
  }
  for (let i = scanIdx; i >= 0; i--) {
    const msg = messages[i]
    if (msg && String(msg.role || "").toLowerCase() === "tool") {
      toolResults.unshift({
        callId: String(msg.tool_call_id || ""),
        content: msg.content ?? "",
        isError: false,
      })
    } else {
      break
    }
  }
  if (toolResults.length > 0 && (trailingNotes.length > 0 || trailingImages.length > 0)) {
    const lastRes = toolResults[toolResults.length - 1]
    const extraParts = []
    if (trailingNotes.length > 0) extraParts.push({ type: "text", text: `\n\n${trailingNotes.join("\n")}` })
    for (const img of trailingImages) {
      const url = img?.image?.image?.url
      if (url) extraParts.push({ type: "input_image", image_url: url })
    }
    if (trailingImages.length === 0 && typeof lastRes.content === "string") {
      lastRes.content += extraParts[0].text
    } else if (Array.isArray(lastRes.content)) {
      lastRes.content = [...lastRes.content, ...extraParts]
    } else {
      const baseText = typeof lastRes.content === "string" ? lastRes.content : JSON.stringify(lastRes.content ?? "")
      lastRes.content = [{ type: "text", text: baseText }, ...extraParts]
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const schemaConfig =
    body?.response_format?.type === "json_schema"
      ? resolveOutputSchemaConfig(body.response_format.json_schema, {
          protocol: "chat",
          paramPath: "response_format.json_schema.schema",
        })
      : { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  const outputSchema = schemaConfig.outputSchema
  const nonStrictSchemaDirective = schemaConfig.nonStrictSchemaDirective
  const outputSchemaError = schemaConfig.outputSchemaError

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  const effectiveContextHint =
    defaults.observedContextWindow || (modelContextWindow ? Math.floor(modelContextWindow * 0.95) : 0)
  const historyMaxChars = computeHistoryCharBudget({
    model,
    observedContextWindow: effectiveContextHint,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const baseInputItems = formatConversationToInput(turns, { maxChars: historyMaxChars })
  const inputItems = nonStrictSchemaDirective
    ? appendTurnInputInstruction(baseInputItems, nonStrictSchemaDirective)
    : baseInputItems
  const latestInputItems =
    nonStrictSchemaDirective && Array.isArray(chainInfo.latestInputItems)
      ? appendTurnInputInstruction(chainInfo.latestInputItems, nonStrictSchemaDirective)
      : chainInfo.latestInputItems
  const developerInstructionsHash = developerInstructions ? hashText(developerInstructions) : ""
  const estimatedPromptTokens = estimatePromptTokens({
    baseInstructions,
    developerInstructions,
    dynamicTools,
    inputItems,
  })
  const estimatedDeltaTokens = estimateToolResultsDeltaTokens(toolResults)

  return {
    protocol: "chat",
    model,
    requestedEffort: effort,
    explicitEffort: Boolean(explicitEffort || defaults.headerEffort),
    effort: clampEffortForModel(model, effort),
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    developerInstructionsHash,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems,
    chainedInputItems: null,
    canReplayFullHistory: true,
    estimatedPromptTokens,
    estimatedDeltaTokens,
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    outputSchemaError,
    outputSchemaMeta: schemaConfig.schemaMeta,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage,
  }
}

export function parseAnthropicRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const explicitEffort =
    body?.output_config?.effort || body?.reasoning?.effort || body?.reasoning_effort || body?.effort
  let effort = resolveRequestEffort(explicitEffort, defaults)
  if (!explicitEffort) {
    if (body?.thinking?.type === "disabled") {
      effort = "low"
    } else if (body?.thinking?.type === "enabled") {
      effort =
        Number(body?.thinking?.budget_tokens || 0) > 0
          ? mapThinkingBudgetToEffort(body.thinking.budget_tokens)
          : "high"
    } else if (body?.thinking?.type === "adaptive") {
      effort = "high"
    }
  }
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true

  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(body?.tools, body?.tool_choice)
  const sysParts = []
  if (typeof body?.system === "string" && body.system.trim()) {
    sysParts.push(body.system.trim())
  } else if (Array.isArray(body?.system)) {
    const sys = extractTextAndImages(body.system).text.trim()
    if (sys) sysParts.push(sys)
  }

  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content)
    turns.push({ role, text: role === "assistant" ? stripDataImageUris(text) : text, images })
  }

  // Extract tool_result blocks from the final user message for live RespondServerRequest continuation.
  const lastMsg = messages[messages.length - 1]
  if (lastMsg && String(lastMsg.role || "").toLowerCase() === "user" && Array.isArray(lastMsg.content)) {
    const trailingNotes = []
    const trailingImages = []
    for (const block of lastMsg.content) {
      if (block?.type === "tool_result") {
        toolResults.push({
          callId: String(block.tool_use_id || ""),
          content: block.content ?? "",
          isError: block.is_error === true,
        })
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        trailingNotes.push(block.text.trim())
      } else if (block?.type === "image" && block.source?.type === "base64" && block.source?.data) {
        const mt = block.source.media_type || "image/png"
        trailingImages.push({ type: "input_image", image_url: `data:${mt};base64,${block.source.data}` })
      } else if (block?.type === "image_url" || block?.type === "input_image") {
        const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url
        if (url) trailingImages.push({ type: "input_image", image_url: url })
      }
    }
    if (toolResults.length > 0 && (trailingNotes.length > 0 || trailingImages.length > 0)) {
      const lastRes = toolResults[toolResults.length - 1]
      const extraParts = []
      if (trailingNotes.length > 0) extraParts.push({ type: "text", text: `\n\n${trailingNotes.join("\n")}` })
      for (const img of trailingImages) extraParts.push(img)
      if (trailingImages.length === 0 && typeof lastRes.content === "string") {
        lastRes.content += extraParts[0].text
      } else if (Array.isArray(lastRes.content)) {
        lastRes.content = [...lastRes.content, ...extraParts]
      } else {
        const baseText = typeof lastRes.content === "string" ? lastRes.content : JSON.stringify(lastRes.content ?? "")
        lastRes.content = [{ type: "text", text: baseText }, ...extraParts]
      }
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    [],
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  const effectiveContextHint =
    defaults.observedContextWindow || (modelContextWindow ? Math.floor(modelContextWindow * 0.95) : 0)
  const historyMaxChars = computeHistoryCharBudget({
    model,
    observedContextWindow: effectiveContextHint,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const inputItems = formatConversationToInput(turns, { maxChars: historyMaxChars })
  const developerInstructionsHash = developerInstructions ? hashText(developerInstructions) : ""
  const estimatedPromptTokens = estimatePromptTokens({
    baseInstructions,
    developerInstructions,
    dynamicTools,
    inputItems,
  })
  const estimatedDeltaTokens = estimateToolResultsDeltaTokens(toolResults)

  return {
    protocol: "anthropic",
    model,
    requestedEffort: effort,
    explicitEffort: Boolean(explicitEffort || defaults.headerEffort),
    effort: clampEffortForModel(model, effort),
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    developerInstructionsHash,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems,
    chainedInputItems: null,
    canReplayFullHistory: true,
    estimatedPromptTokens,
    estimatedDeltaTokens,
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema: undefined,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage: true,
  }
}

export function buildModelsListResponse(models, { maxContextWindow = false } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: models.filter(m => isConversationModel(m)).map((m) => ({
      id: m.id,
      object: "model",
      created: now,
      owned_by: "codex-aeon",
      display_name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      context_length: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      max_output_tokens: m.output || 128000,
      supported_reasoning_efforts: m.efforts || ["low", "medium", "high", "xhigh", "max"],
      supported_service_tiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : ["fast"],
    })),
  }
}
