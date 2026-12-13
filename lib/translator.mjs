import crypto from "node:crypto"
import {
  AEON_CLOUD_BASELINE_TOKENS,
  CLOUD_BUILTIN_NAMESPACES,
  CLOUD_BUILTIN_TOOL_NAMES,
  DEFAULT_IMAGE_MODEL_ID,
  LOCAL_TOOL_ALIAS_PREFIX,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_TOOL_OUTPUT_CHARS,
  clampEffortForModel,
  getMaxModelContextWindow,
  getModelContextWindow,
  isImageGenerationModel,
  mapThinkingBudgetToEffort,
  normalizeEffort,
  normalizeModelContextWindow,
  normalizeServiceTier,
  resolveImageBackendModel,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  AsbRpcError,
  callDirectCodexImages,
  executeAeonChildStream,
  defaultSessionManager,
  credPrincipalKey,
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
 * Resolves OpenAI json_schema structured output configuration against Codex Cloud's
 * strict-only AddUserMessage.outputSchema constraint without mutating caller schemas:
 * - strict === true: passes schema verbatim to AddUserMessage.outputSchema so valid strict
 *   schemas get native constrained output and invalid strict schemas return exact HTTP 400 errors.
 * - non-strict (strict === false or omitted): validates basic JSON Schema well-formedness first;
 *   uses native AddUserMessage.outputSchema only if already strict-compatible, otherwise falls back
 *   to a per-turn JSON Schema directive so optional fields and additionalProperties semantics stay intact.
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
        // DotCloud provides native built-in image_gen inside aeon_child; never alias/shadow it as a client dynamicTool.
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

function resolveClientToolCall(ev, fallbackMetaMap) {
  const map = (ev.toolMetaMap && ev.toolMetaMap.size > 0 ? ev.toolMetaMap : fallbackMetaMap) || null
  const wireNs = String(ev.namespace || "")
  const wireName = String(ev.name || "")
  const meta =
    (map && wireNs && map.get(`${wireNs}::${wireName}`)) ||
    (map && map.get(wireName)) ||
    null

  let originalName = meta?.originalName || wireName
  let originalNamespace = meta?.originalNamespace ?? wireNs
  if (!meta && originalName.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const stripped = originalName.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
    if (CLOUD_BUILTIN_TOOL_NAMES.has(stripped)) originalName = stripped
  }
  if (!meta && originalNamespace.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const strippedNs = originalNamespace.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
    if (CLOUD_BUILTIN_NAMESPACES.has(strippedNs)) originalNamespace = strippedNs
  }

  const kind = meta?.kind || "function"
  let customInput = ""
  if (kind === "custom") {
    const args = ev.argumentsObj
    if (typeof args === "string") {
      customInput = args
    } else if (args && typeof args === "object") {
      if (typeof args.input === "string") customInput = args.input
      else if (typeof args.patch === "string") customInput = args.patch
      else {
        const vals = Object.values(args)
        if (vals.length === 1 && typeof vals[0] === "string") customInput = vals[0]
        else customInput = ev.argumentsJson || JSON.stringify(args)
      }
    } else {
      customInput = ev.argumentsJson || ""
    }
  }

  return {
    ...ev,
    name: originalName,
    namespace: originalNamespace,
    kind,
    customInput,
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

function computeCompletedThreadHash(configFingerprint, filteredTurns, assistantText) {
  const trimmed = String(assistantText || "").trim()
  const withAssistant = trimmed
    ? [...(filteredTurns || []), { role: "assistant", text: trimmed, images: [] }]
    : [...(filteredTurns || [])]
  return hashText(`${configFingerprint}\0${withAssistant.map(serializeTurnForHash).join("\u001f")}`)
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

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const explicitEffort = body?.reasoning?.effort || body?.reasoning_effort || body?.effort
  const effort = resolveRequestEffort(explicitEffort, defaults)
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
    explicitEffort: Boolean(explicitEffort || defaults.headerEffort),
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

function sse(eventName, payload) {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload)
  return eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`
}

function toResponsesUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    }
  }
  return {
    input_tokens: u.inputTokens || 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    output_tokens: u.outputTokens || 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

function toChatUsage(u) {
  if (!u) {
    return {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    }
  }
  return {
    prompt_tokens: u.inputTokens || 0,
    prompt_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    completion_tokens: u.outputTokens || 0,
    completion_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

export function toAnthropicUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    }
  }
  const totalIn = Number(u.inputTokens || 0)
  const cacheRead = Number(u.cachedInputTokens || 0)
  const cacheWrite = Number(u.cacheWriteInputTokens || 0)
  return {
    // Anthropic input_tokens excludes cached tokens (total = input_tokens + cache_read + cache_creation).
    input_tokens: Math.max(0, totalIn - cacheRead),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: Number(u.outputTokens || 0),
  }
}

function normalizeBase64ImageData(raw) {
  if (typeof raw !== "string") return ""
  let s = raw.trim()
  if (!s) return ""
  const m = s.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/is)
  if (m) s = m[1]
  s = s.replace(/\s+/g, "")
  return s
}

function normalizeImageItemId(rawId) {
  const s = typeof rawId === "string" ? rawId.trim() : ""
  if (!s) return `ig_${crypto.randomBytes(8).toString("hex")}`
  return s.startsWith("ig_") ? s : `ig_${s}`
}

function buildResponsesObject({ id, createdAt, model, effort, serviceTier, status, text, reasoningText, toolCalls = [], generatedImages = [], outputItems = null, msgItemId, reasoningItemId, usage, error, errorCode = "server_error" }) {
  const output = Array.isArray(outputItems) ? [...outputItems] : []
  if (!Array.isArray(outputItems)) {
    if (reasoningText) {
      output.push({
        id: reasoningItemId,
        type: "reasoning",
        status: status === "completed" ? "completed" : "in_progress",
        summary: [{ type: "summary_text", text: reasoningText }],
      })
    }
    for (const img of generatedImages) {
      output.push({
        id: img.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`,
        type: "image_generation_call",
        status: img.result ? "completed" : "failed",
        ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
        result: img.result || null,
      })
    }
    if (text || (status === "completed" && toolCalls.length === 0 && generatedImages.length === 0)) {
      output.push({
        id: msgItemId,
        type: "message",
        status: status === "completed" ? "completed" : "in_progress",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text,
            annotations: [],
          },
        ],
      })
    }
    for (const tc of toolCalls) {
      if (tc.kind === "custom") {
        output.push({
          id: tc.itemId || `ctc_${crypto.randomBytes(8).toString("hex")}`,
          type: "custom_tool_call",
          status: "completed",
          call_id: tc.callId,
          name: tc.name,
          input: tc.customInput ?? "",
        })
      } else {
        output.push({
          id: tc.itemId || `fc_${crypto.randomBytes(8).toString("hex")}`,
          type: "function_call",
          status: "completed",
          call_id: tc.callId,
          name: tc.name,
          ...(tc.namespace ? { namespace: tc.namespace } : {}),
          arguments: tc.argumentsJson,
        })
      }
    }
  }
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: error ? { code: errorCode || "server_error", message: String(error) } : null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    reasoning: { effort: clampEffortForModel(model, effort), summary: reasoningText ? "auto" : null },
    service_tier: serviceTier || "default",
    usage: status === "completed" ? toResponsesUsage(usage) : null,
    metadata: {
      upstream: "codex-cloud-backend",
      thread_source: "aeon_child",
      ...(serviceTier ? { applied_service_tier: serviceTier } : {}),
    },
  }
}

function stripHarnessBoilerplateForImagePrompt(raw) {
  let s = String(raw || "")
  s = s.replace(
    /<(environment_context|permissions instructions|INSTRUCTIONS|system-reminder|collaboration_mode|skills_instructions|user_instructions|turn_aborted)[^>]*>[\s\S]*?<\/\1>/gi,
    "",
  )
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
  s = s.replace(/^#\s*AGENTS\.md instructions[\s\S]*$/gim, "")
  return s.trim()
}

function extractImagePromptFromTurns(filteredTurns) {
  const turns = Array.isArray(filteredTurns) ? filteredTurns : []
  let lastAssistantIdx = -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  const tailUsers = turns.slice(lastAssistantIdx + 1).filter((t) => t?.role === "user")
  const candidates = tailUsers.length > 0 ? tailUsers : turns.filter((t) => t?.role === "user")
  const inputImages = []
  const promptParts = []
  for (const t of candidates) {
    for (const img of t.images || []) {
      const url = img?.image?.image?.url
      if (url) inputImages.push(url)
    }
    const cleaned = stripHarnessBoilerplateForImagePrompt(t.text)
    if (cleaned) promptParts.push(cleaned)
  }
  const prompt =
    promptParts.join("\n\n").trim() ||
    candidates
      .map((t) => String(t.text || "").trim())
      .filter(Boolean)
      .at(-1) ||
    ""
  return { prompt, inputImages }
}

function buildImageMarkdownReply(images, outputFormat = "png") {
  const fmt = outputFormat === "jpeg" || outputFormat === "webp" ? outputFormat : "png"
  const blocks = []
  for (const img of images) {
    if (!img?.b64_json) continue
    blocks.push(`![Generated Image](data:image/${fmt};base64,${img.b64_json})`)
  }
  return blocks.join("\n\n")
}

function normalizeImageUsageForProtocol(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null
  return {
    inputTokens: Number(rawUsage.input_tokens || 0),
    cachedInputTokens: Number(rawUsage.input_tokens_details?.cached_tokens || 0),
    cacheWriteInputTokens: 0,
    outputTokens: Number(rawUsage.output_tokens || 0),
    reasoningOutputTokens: Number(rawUsage.output_tokens_details?.reasoning_tokens || 0),
    totalTokens:
      Number(rawUsage.total_tokens || 0) ||
      Number(rawUsage.input_tokens || 0) + Number(rawUsage.output_tokens || 0),
  }
}

/**
 * Handles chat/responses/messages requests when the caller directly selects a virtual image model
 * (e.g. codex-aeon/gpt-image-2 in Codex Desktop or DSH) instead of calling /v1/images/generations.
 * Routes through executeImageGenerationRequest (direct gpt-image-2-codex + DotCloud aeon_child fallback)
 * and formats the result cleanly for Responses (image_generation_call), Chat, or Anthropic.
 */
async function executeImageModelAsProtocolRequest(
  parsed,
  cred,
  {
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    imageRoute = "auto",
    onComplete,
  } = {},
) {
  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
  const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
  const createdAt = Math.floor(Date.now() / 1000)

  const { prompt, inputImages } = extractImagePromptFromTurns(parsed.filteredTurns)
  const reqData = {
    isEdit: inputImages.length > 0,
    model: parsed.model || DEFAULT_IMAGE_MODEL_ID,
    prompt,
    n: 1,
    size: "",
    quality: "",
    background: "",
    style: "",
    outputFormat: "",
    responseFormat: "",
    inputFidelity: "",
    moderation: "",
    gif: null,
    inputImages,
    maskImage: null,
  }

  const runImageGeneration = async (runSignal) => {
    const imgRes = await executeImageGenerationRequest(reqData, cred, {
      sessionManager,
      fetchImpl,
      signal: runSignal,
      serviceTier: parsed.serviceTier,
      imageRoute,
      onComplete,
    })
    const imgJson = await imgRes.json().catch(() => ({}))
    if (!imgRes.ok) {
      const errObj = imgJson?.error || {}
      throw new AsbRpcError(errObj.message || `Image generation failed (HTTP ${imgRes.status})`, {
        httpStatus: imgRes.status,
        errorType: errObj.type || undefined,
        errorCode: errObj.code || undefined,
        param: errObj.param || undefined,
        retryAfter: imgRes.headers?.get?.("retry-after") || undefined,
        signIn: imgRes.status === 401 ? "expired" : undefined,
      })
    }
    const items = Array.isArray(imgJson?.data) ? imgJson.data : []
    const outputFormat = String(imgJson?.output_format || "png").toLowerCase()
    const effectiveModel = imgJson?.model || parsed.model || DEFAULT_IMAGE_MODEL_ID
    const usage = normalizeImageUsageForProtocol(imgJson?.usage)
    return { items, outputFormat, effectiveModel, usage }
  }

  if (!parsed.stream) {
    let result
    try {
      result = await runImageGeneration(signal)
    } catch (err) {
      if (signal?.aborted) throw err
      return buildProtocolErrorResponse(parsed.protocol, err)
    }

    const generatedImages = result.items.map((img) => ({
      itemId: normalizeImageItemId(img.generation_id || ""),
      status: img.b64_json ? "completed" : "failed",
      result: img.b64_json || "",
      revisedPrompt: img.revised_prompt || "",
    }))
    const markdown = buildImageMarkdownReply(result.items, result.outputFormat)

    if (parsed.protocol === "responses") {
      return Response.json(
        buildResponsesObject({
          id: respId,
          createdAt,
          model: result.effectiveModel,
          effort: parsed.effort,
          serviceTier: parsed.serviceTier,
          status: "completed",
          text: "",
          reasoningText: "",
          toolCalls: [],
          generatedImages,
          msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
          reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
          usage: result.usage,
        }),
      )
    }

    if (parsed.protocol === "anthropic") {
      return Response.json({
        id: msgId,
        type: "message",
        role: "assistant",
        model: result.effectiveModel,
        content: [{ type: "text", text: markdown }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: toAnthropicUsage(result.usage),
      })
    }

    return Response.json({
      id: chatId,
      object: "chat.completion",
      created: createdAt,
      model: result.effectiveModel,
      service_tier: parsed.serviceTier || "default",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: markdown },
          finish_reason: "stop",
        },
      ],
      usage: toChatUsage(result.usage),
    })
  }

  // Streaming SSE mode: open headers immediately with keepalive so clients never time out while drawing.
  const streamCtl = new AbortController()
  const onParentAbort = () => streamCtl.abort()
  if (signal) {
    if (signal.aborted) streamCtl.abort()
    else signal.addEventListener("abort", onParentAbort, { once: true })
  }
  const cleanupParentSignal = () => {
    if (signal) signal.removeEventListener("abort", onParentAbort)
  }

  const encoder = new TextEncoder()
  let keepalive = null
  let cancelled = false

  const bodyStream = new ReadableStream({
    async start(controller) {
      const emit = (chunk) => {
        if (cancelled) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {}
      }
      keepalive = setInterval(() => {
        if (cancelled) return
        emit(": keepalive\n\n")
      }, 5000)

      let seq = 0
      const imgItemId = `ig_${crypto.randomBytes(8).toString("hex")}`
      const msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
      const reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`

      try {
        if (parsed.protocol === "responses") {
          const initial = buildResponsesObject({
            id: respId,
            createdAt,
            model: parsed.model,
            effort: parsed.effort,
            serviceTier: parsed.serviceTier,
            status: "in_progress",
            text: "",
            reasoningText: "",
            outputItems: [],
            msgItemId,
            reasoningItemId,
            usage: null,
          })
          emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }))
          emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }))
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: 0,
              item: { id: imgItemId, type: "image_generation_call", status: "in_progress", result: null },
            }),
          )
          emit(
            sse("response.image_generation_call.in_progress", {
              type: "response.image_generation_call.in_progress",
              sequence_number: seq++,
              item_id: imgItemId,
              output_index: 0,
            }),
          )
          emit(
            sse("response.image_generation_call.generating", {
              type: "response.image_generation_call.generating",
              sequence_number: seq++,
              item_id: imgItemId,
              output_index: 0,
            }),
          )
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: parsed.model,
              service_tier: parsed.serviceTier || "default",
              choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model: parsed.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: toAnthropicUsage(null),
              },
            }),
          )
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            }),
          )
        }

        const result = await runImageGeneration(streamCtl.signal)
        if (cancelled || streamCtl.signal.aborted) return

        const firstImg = result.items[0] || {}
        const markdown = buildImageMarkdownReply(result.items, result.outputFormat)

        if (parsed.protocol === "responses") {
          const doneItem = {
            id: imgItemId,
            type: "image_generation_call",
            status: firstImg.b64_json ? "completed" : "failed",
            ...(firstImg.revised_prompt ? { revised_prompt: firstImg.revised_prompt } : {}),
            result: firstImg.b64_json || null,
          }
          emit(
            sse("response.image_generation_call.completed", {
              type: "response.image_generation_call.completed",
              sequence_number: seq++,
              item_id: imgItemId,
              output_index: 0,
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: 0,
              item: doneItem,
            }),
          )
          const doneResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: result.effectiveModel,
            effort: parsed.effort,
            serviceTier: parsed.serviceTier,
            status: "completed",
            text: "",
            reasoningText: "",
            outputItems: [doneItem],
            msgItemId,
            reasoningItemId,
            usage: result.usage,
          })
          emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }))
        } else if (parsed.protocol === "chat") {
          const CHUNK_SIZE = 32768
          for (let off = 0; off < markdown.length; off += CHUNK_SIZE) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: result.effectiveModel,
                choices: [{ index: 0, delta: { content: markdown.slice(off, off + CHUNK_SIZE) }, finish_reason: null }],
              }),
            )
          }
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: result.effectiveModel,
              service_tier: parsed.serviceTier || "default",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            }),
          )
          if (parsed.includeUsage && result.usage) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: result.effectiveModel,
                choices: [],
                usage: toChatUsage(result.usage),
              }),
            )
          }
          emit(sse("", "[DONE]"))
        } else if (parsed.protocol === "anthropic") {
          const CHUNK_SIZE = 32768
          for (let off = 0; off < markdown.length; off += CHUNK_SIZE) {
            emit(
              sse("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: markdown.slice(off, off + CHUNK_SIZE) },
              }),
            )
          }
          emit(sse("content_block_stop", { type: "content_block_stop", index: 0 }))
          emit(
            sse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: toAnthropicUsage(result.usage),
            }),
          )
          emit(sse("message_stop", { type: "message_stop" }))
        }
      } catch (err) {
        if (cancelled || streamCtl.signal.aborted) return
        const info = classifyProtocolError(parsed.protocol, err)
        if (parsed.protocol === "responses") {
          const failedResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: parsed.model,
            effort: parsed.effort,
            serviceTier: parsed.serviceTier,
            status: "failed",
            text: "",
            reasoningText: "",
            outputItems: [],
            msgItemId,
            reasoningItemId,
            usage: null,
            error: info.message,
            errorCode: info.code,
          })
          emit(sse("response.failed", { type: "response.failed", sequence_number: seq++, response: failedResp }))
          emit(
            sse("error", {
              type: "error",
              message: info.message,
              code: info.code,
              ...(info.param ? { param: info.param } : {}),
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(sse("error", { type: "error", error: { type: info.type, message: info.message } }))
        } else {
          emit(
            sse("", {
              error: {
                message: info.message,
                type: info.type,
                code: info.code,
                ...(info.param ? { param: info.param } : {}),
              },
            }),
          )
          emit(sse("", "[DONE]"))
        }
      } finally {
        cleanupParentSignal()
        if (keepalive) {
          clearInterval(keepalive)
          keepalive = null
        }
        try {
          controller.close()
        } catch {}
      }
    },
    cancel() {
      cancelled = true
      cleanupParentSignal()
      if (keepalive) {
        clearInterval(keepalive)
        keepalive = null
      }
      streamCtl.abort()
    },
  })

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}

/**
 * Executes a parsed protocol request against DotCloud (aeon_child) and returns a standard Web Response
 * (either text/event-stream SSE or application/json).
 */
export async function executeProtocolRequest(
  parsed,
  cred,
  {
    warmPool = true,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    onComplete,
    onDebugEvent,
    explicitThreadId,
    preCommitTimeoutMs = 600,
    imageRoute = "auto",
  } = {},
) {
  if (parsed?.outputSchemaError) {
    const schemaErr = new AsbRpcError(parsed.outputSchemaError.message, {
      httpStatus: parsed.outputSchemaError.httpStatus || 400,
      errorType: parsed.outputSchemaError.type || "invalid_request_error",
      errorCode: parsed.outputSchemaError.code || "invalid_json_schema",
      param: parsed.outputSchemaError.param,
    })
    return buildProtocolErrorResponse(parsed.protocol, schemaErr)
  }

  if (isImageGenerationModel(parsed?.model)) {
    return executeImageModelAsProtocolRequest(parsed, cred, {
      sessionManager,
      fetchImpl,
      signal,
      imageRoute,
      onComplete,
    })
  }

  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
  const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
  const createdAt = Math.floor(Date.now() / 1000)

  const streamOpts = {
    model: parsed.model,
    effort: parsed.effort,
    serviceTier: parsed.serviceTier,
    modelContextWindow: parsed.modelContextWindow ?? null,
    inputItems: parsed.inputItems,
    latestInputItems: parsed.latestInputItems,
    chainedInputItems: parsed.chainedInputItems,
    baseInstructions: parsed.baseInstructions,
    developerInstructions: parsed.developerInstructions,
    developerInstructionsHash: parsed.developerInstructionsHash,
    dynamicTools: parsed.dynamicTools,
    toolMetaMap: parsed.toolMetaMap,
    toolResults: parsed.toolResults,
    conversationPrefixHash: parsed.conversationPrefixHash,
    outputSchema: parsed.outputSchema,
    reasoningSummary: parsed.reasoningSummary,
    warmPool,
    previousResponseId: parsed.previousResponseId,
    threadId: explicitThreadId,
    canReplayFullHistory: parsed.canReplayFullHistory,
    estimatedPromptTokens: parsed.estimatedPromptTokens || 0,
    estimatedDeltaTokens: parsed.estimatedDeltaTokens || 0,
    sessionManager,
    fetchImpl,
    signal,
    onDebugEvent,
  }

  const saveCompletedConversation = (threadId, effectiveModel, appliedServiceTier, text, toolCalls, usage = null) => {
    if (!threadId) return
    if (parsed.protocol === "responses") {
      sessionManager.saveChain(respId, threadId, effectiveModel, cred, {
        devHash: parsed.developerInstructionsHash || "",
        usage,
      })
    }
    // Never save a delta-only previous_response_id / explicitThreadId turn into convThreads,
    // or an unrelated stateless request matching the short delta prefix could hijack the chained thread.
    if (
      !parsed.previousResponseId &&
      !explicitThreadId &&
      toolCalls.length === 0 &&
      parsed.configFingerprint &&
      Array.isArray(parsed.filteredTurns) &&
      parsed.filteredTurns.length > 0
    ) {
      const nextHash = computeCompletedThreadHash(parsed.configFingerprint, parsed.filteredTurns, text)
      sessionManager.saveConversationThread(nextHash, {
        threadId,
        accountId: cred?.accountId || "",
        principalKey: credPrincipalKey(cred),
        cred,
        model: effectiveModel,
        appliedServiceTier,
        lastUsage: usage,
      })
    }
  }

  // Non-streaming mode: collect full turn before responding.
  if (!parsed.stream) {
    let text = ""
    let reasoningText = ""
    let fallbackText = ""
    let usage = null
    let effectiveModel = parsed.model
    let appliedServiceTier = parsed.serviceTier || null
    let turnError = null
    let turnErrorInfo = null
    let turnErrorHttpStatus = undefined
    let turnErrorType = null
    let turnErrorCode = null
    let turnErrorParam = null
    let turnContextExceeded = false
    let threadId = null
    const toolCalls = []
    const generatedImages = []

    try {
      for await (const ev of executeAeonChildStream(cred, streamOpts)) {
        if (ev.type === "thread_ready") {
          threadId = ev.threadId
          if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
        } else if (ev.type === "text_delta") {
          text += ev.delta
        } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
          reasoningText += ev.delta
        } else if (ev.type === "agent_message_completed" && ev.text) {
          fallbackText = ev.text
        } else if (ev.type === "image_generation_completed") {
          const cleanB64 = normalizeBase64ImageData(ev.result)
          generatedImages.push({
            itemId: normalizeImageItemId(ev.itemId),
            status: cleanB64 ? "completed" : (ev.status || "failed"),
            result: cleanB64,
            revisedPrompt: ev.revisedPrompt || "",
            failure: ev.failure || null,
          })
        } else if (ev.type === "tool_call") {
          const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
          toolCalls.push({
            ...resolved,
            itemId: `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`,
          })
        } else if (ev.type === "token_usage") {
          usage = ev.usage
        } else if (ev.type === "turn_completed") {
          usage = ev.usage || usage
          effectiveModel = ev.effectiveModel || effectiveModel
          if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
          turnError = ev.error
          turnErrorInfo = ev.errorInfo || null
          turnErrorHttpStatus = ev.errorHttpStatus
          turnErrorType = ev.errorType || null
          turnErrorCode = ev.errorCode || null
          turnErrorParam = ev.errorParam || null
          turnContextExceeded = Boolean(ev.contextWindowExceeded)
        }
      }
    } catch (err) {
      const classified = classifyProtocolError(parsed.protocol, err)
      if (classified.isContextOverflow || classified.httpStatus === 400) {
        return buildProtocolErrorResponse(parsed.protocol, err)
      }
      throw err
    }

    if (!text && fallbackText && toolCalls.length === 0) text = fallbackText
    if (turnError) {
      const errObj = new AsbRpcError(turnError, {
        httpStatus: turnErrorHttpStatus,
        errorType: turnErrorType,
        errorCode: turnErrorCode,
        param: turnErrorParam,
        codexErrorInfo: turnErrorInfo,
        contextWindowExceeded: turnContextExceeded,
      })
      return buildProtocolErrorResponse(parsed.protocol, errObj)
    }

    saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls, usage)
    onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, generatedImages, threadId })

    if (parsed.protocol === "responses") {
      const payload = buildResponsesObject({
        id: respId,
        createdAt,
        model: effectiveModel,
        effort: parsed.effort,
        serviceTier: appliedServiceTier,
        status: "completed",
        text,
        reasoningText,
        toolCalls,
        generatedImages,
        msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
        reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
        usage,
      })
      return Response.json(payload)
    }

    if (parsed.protocol === "anthropic") {
      const content = []
      if (reasoningText) content.push({ type: "thinking", thinking: reasoningText })
      if (text || toolCalls.length === 0) content.push({ type: "text", text })
      for (const tc of toolCalls) {
        content.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: tc.argumentsObj || {},
        })
      }
      return Response.json({
        id: msgId,
        type: "message",
        role: "assistant",
        model: effectiveModel,
        content,
        stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: toAnthropicUsage(usage),
      })
    }

    // OpenAI Chat Completions JSON
    return Response.json({
      id: chatId,
      object: "chat.completion",
      created: createdAt,
      model: effectiveModel,
      service_tier: appliedServiceTier || "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: toolCalls.length > 0 && !text ? null : text,
            ...(reasoningText ? { reasoning_content: reasoningText } : {}),
            ...(toolCalls.length > 0
              ? {
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.callId,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: tc.argumentsJson,
                    },
                  })),
                }
              : {}),
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: toChatUsage(usage),
    })
  }

  // Streaming SSE mode: await upstream thread admission before returning HTTP 200 SSE headers
  // so pre-admission 401/403/429/5xx failures propagate as real HTTP status codes (enabling Magpie
  // token refresh and multi-account failover) and opening frames reflect server-confirmed service_tier.
  const streamCtl = new AbortController()
  const onParentAbort = () => streamCtl.abort()
  if (signal) {
    if (signal.aborted) streamCtl.abort()
    else signal.addEventListener("abort", onParentAbort, { once: true })
  }
  const cleanupParentSignal = () => {
    if (signal) signal.removeEventListener("abort", onParentAbort)
  }

  const streamGen = executeAeonChildStream(cred, { ...streamOpts, signal: streamCtl.signal })
  const bufferedEvents = []
  let pendingStep = null
  let streamDone = false
  let cancelled = false
  let initialAppliedServiceTier = parsed.serviceTier || null
  let initialThreadId = null
  let initialUsage = null

  try {
    while (true) {
      const step = await streamGen.next()
      if (step.done) {
        streamDone = true
        break
      }
      const ev = step.value
      bufferedEvents.push(ev)
      if (ev.type === "thread_ready") {
        initialThreadId = ev.threadId
        if ("appliedServiceTier" in ev) initialAppliedServiceTier = ev.appliedServiceTier
      } else if (ev.type === "token_usage" && ev.usage) {
        initialUsage = ev.usage
      }
      if (ev.type === "admitted" || (ev.type === "attached" && bufferedEvents.some((x) => x.resumedToolTurn))) {
        break
      }
    }

    // Wait briefly after admission for fast upstream validation/prefill errors before committing HTTP 200 SSE:
    // - Chat & Anthropic: surface both contextWindowExceeded and invalid_json_schema as real HTTP 400 JSON.
    // - Responses with outputSchema: surface fast HTTP 400 validation errors (e.g. invalid_json_schema)
    //   as real HTTP 400 JSON while preserving Responses' spec-defined response.failed SSE path for context overflow.
    const shouldPreCommitWait =
      !streamDone &&
      preCommitTimeoutMs > 0 &&
      (parsed.protocol !== "responses" || Boolean(parsed.outputSchema))
    if (shouldPreCommitWait) {
      const effectivePreCommitMs = parsed.outputSchema ? Math.max(preCommitTimeoutMs, 1000) : preCommitTimeoutMs
      const deadline = Date.now() + effectivePreCommitMs
      while (!streamDone) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        pendingStep = streamGen.next()
        let timerId = null
        const raced = await Promise.race([
          pendingStep.then((step) => ({ kind: "step", step })),
          new Promise((resolve) => {
            timerId = setTimeout(() => resolve({ kind: "timeout" }), remaining)
          }),
        ])
        if (timerId) clearTimeout(timerId)
        if (raced.kind === "timeout") {
          break
        }
        pendingStep = null
        if (raced.step.done) {
          streamDone = true
          break
        }
        const ev = raced.step.value
        bufferedEvents.push(ev)
        if (ev.type === "thread_ready") {
          initialThreadId = ev.threadId
          if ("appliedServiceTier" in ev) initialAppliedServiceTier = ev.appliedServiceTier
        } else if (ev.type === "token_usage" && ev.usage) {
          initialUsage = ev.usage
        }
        if (ev.type === "turn_completed" && ev.error) {
          const errObj = new AsbRpcError(ev.error, {
            httpStatus: ev.errorHttpStatus,
            errorType: ev.errorType,
            errorCode: ev.errorCode,
            param: ev.errorParam,
            codexErrorInfo: ev.errorInfo,
            contextWindowExceeded: ev.contextWindowExceeded,
          })
          const classified = classifyProtocolError(parsed.protocol, errObj)
          if (parsed.protocol !== "responses" || !classified.isContextOverflow) {
            cleanupParentSignal()
            streamCtl.abort()
            streamDone = true
            await streamGen.return?.().catch?.(() => {})
            return buildProtocolErrorResponse(parsed.protocol, errObj)
          }
          break
        }
        if (
          ev.type === "text_delta" ||
          ev.type === "reasoning_delta" ||
          ev.type === "reasoning_summary_delta" ||
          ev.type === "tool_call" ||
          ev.type === "image_generation_started" ||
          ev.type === "image_generation_completed" ||
          ev.type === "turn_completed" ||
          (ev.type === "agent_message_completed" && ev.text)
        ) {
          break
        }
      }
    }
  } catch (err) {
    cleanupParentSignal()
    streamCtl.abort()
    if (!streamDone) {
      streamDone = true
      await streamGen.return?.().catch?.(() => {})
    }
    const classified = classifyProtocolError(parsed.protocol, err)
    if (
      classified.httpStatus === 400 &&
      (parsed.protocol !== "responses" || !classified.isContextOverflow)
    ) {
      return buildProtocolErrorResponse(parsed.protocol, err)
    }
    throw err
  }

  const encoder = new TextEncoder()
  let keepalive = null
  const bodyStream = new ReadableStream({
    async start(controller) {
      const emit = (chunk) => {
        if (cancelled) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {}
      }
      keepalive = setInterval(() => {
        if (cancelled) return
        emit(": keepalive\n\n")
      }, 5000)
      let seq = 0
      let text = ""
      let reasoningText = ""
      let fallbackText = ""
      let usage = null
      let effectiveModel = parsed.model
      let appliedServiceTier = initialAppliedServiceTier
      let threadId = initialThreadId
      let sawTurnCompleted = false
      const toolCalls = []
      const generatedImages = []
      const activeImageCalls = new Map()
      const responsesOutputItems = []

      let currentMsgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
      let currentReasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
      let currentMsgText = ""
      let currentReasoningText = ""
      let reasoningOpen = false
      let textOpen = false
      let everOpenedText = false
      let nextOutputIndex = 0
      let reasoningOutputIndex = 0
      let textOutputIndex = 0

      // Anthropic block indexes
      let anthropicBlockIndex = 0
      let anthropicThinkingIdx = -1
      let anthropicTextIdx = -1

      const closeTextIfOpen = () => {
        if (!textOpen) return
        textOpen = false
        if (parsed.protocol === "responses") {
          const item = {
            id: currentMsgItemId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: currentMsgText, annotations: [] }],
          }
          responsesOutputItems.push(item)
          emit(
            sse("response.output_text.done", {
              type: "response.output_text.done",
              sequence_number: seq++,
              item_id: currentMsgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              text: currentMsgText,
            }),
          )
          emit(
            sse("response.content_part.done", {
              type: "response.content_part.done",
              sequence_number: seq++,
              item_id: currentMsgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: currentMsgText, annotations: [] },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicTextIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicTextIdx }))
        }
        currentMsgText = ""
      }

      const closeReasoningIfOpen = () => {
        if (!reasoningOpen) return
        reasoningOpen = false
        if (parsed.protocol === "responses") {
          const item = {
            id: currentReasoningItemId,
            type: "reasoning",
            status: "completed",
            summary: [{ type: "summary_text", text: currentReasoningText }],
          }
          responsesOutputItems.push(item)
          emit(
            sse("response.reasoning_summary_text.done", {
              type: "response.reasoning_summary_text.done",
              sequence_number: seq++,
              item_id: currentReasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              text: currentReasoningText,
            }),
          )
          emit(
            sse("response.reasoning_summary_part.done", {
              type: "response.reasoning_summary_part.done",
              sequence_number: seq++,
              item_id: currentReasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: currentReasoningText },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicThinkingIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicThinkingIdx }))
        }
        currentReasoningText = ""
      }

      const openReasoningIfNeeded = () => {
        if (reasoningOpen) return
        closeTextIfOpen()
        reasoningOpen = true
        currentReasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
        currentReasoningText = ""
        if (parsed.protocol === "responses") {
          reasoningOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: { id: currentReasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
            }),
          )
          emit(
            sse("response.reasoning_summary_part.added", {
              type: "response.reasoning_summary_part.added",
              sequence_number: seq++,
              item_id: currentReasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: "" },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicThinkingIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicThinkingIdx,
              content_block: { type: "thinking", thinking: "" },
            }),
          )
        }
      }

      const openTextIfNeeded = () => {
        if (textOpen) return
        closeReasoningIfOpen()
        textOpen = true
        everOpenedText = true
        currentMsgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
        currentMsgText = ""
        if (parsed.protocol === "responses") {
          textOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: { id: currentMsgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
            }),
          )
          emit(
            sse("response.content_part.added", {
              type: "response.content_part.added",
              sequence_number: seq++,
              item_id: currentMsgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicTextIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicTextIdx,
              content_block: { type: "text", text: "" },
            }),
          )
        }
      }

      try {
        // Emit opening envelope immediately so gateways/clients see live SSE headers & start events.
        if (parsed.protocol === "responses") {
          const initial = buildResponsesObject({
            id: respId,
            createdAt,
            model: parsed.model,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "in_progress",
            text: "",
            reasoningText: "",
            msgItemId: currentMsgItemId,
            reasoningItemId: currentReasoningItemId,
            usage: null,
          })
          emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }))
          emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: parsed.model,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          const startUsage = initialUsage
            ? { ...toAnthropicUsage(initialUsage), output_tokens: 0 }
            : { input_tokens: 0, output_tokens: 0 }
          emit(
            sse("message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model: parsed.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: startUsage,
              },
            }),
          )
        }

        const allEvents = async function* () {
          for (const ev of bufferedEvents) {
            if (cancelled || streamCtl.signal.aborted) return
            yield ev
          }
          if (pendingStep) {
            const firstStep = await pendingStep
            pendingStep = null
            if (cancelled || streamCtl.signal.aborted) return
            if (firstStep.done) {
              streamDone = true
              return
            }
            yield firstStep.value
          }
          if (!streamDone && !cancelled && !streamCtl.signal.aborted) {
            for await (const ev of streamGen) {
              if (cancelled || streamCtl.signal.aborted) return
              yield ev
            }
            streamDone = true
          }
        }

        for await (const ev of allEvents()) {
          if (ev.type === "thread_ready") {
            threadId = ev.threadId
            if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
          } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
            openReasoningIfNeeded()
            reasoningText += ev.delta
            currentReasoningText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.reasoning_summary_text.delta", {
                  type: "response.reasoning_summary_text.delta",
                  sequence_number: seq++,
                  item_id: currentReasoningItemId,
                  output_index: reasoningOutputIndex,
                  summary_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicThinkingIdx,
                  delta: { type: "thinking_delta", thinking: ev.delta },
                }),
              )
            }
          } else if (ev.type === "text_delta") {
            openTextIfNeeded()
            text += ev.delta
            currentMsgText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.output_text.delta", {
                  type: "response.output_text.delta",
                  sequence_number: seq++,
                  item_id: currentMsgItemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicTextIdx,
                  delta: { type: "text_delta", text: ev.delta },
                }),
              )
            }
          } else if (ev.type === "tool_call") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
            const itemId = `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`
            const tc = { ...resolved, itemId }
            toolCalls.push(tc)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              if (tc.kind === "custom") {
                const doneItem = {
                  id: itemId,
                  type: "custom_tool_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  input: tc.customInput,
                }
                responsesOutputItems.push(doneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "custom_tool_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      input: "",
                    },
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.delta", {
                    type: "response.custom_tool_call_input.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.customInput,
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.done", {
                    type: "response.custom_tool_call_input.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    input: tc.customInput,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: doneItem,
                  }),
                )
              } else {
                const doneItem = {
                  id: itemId,
                  type: "function_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  ...(tc.namespace ? { namespace: tc.namespace } : {}),
                  arguments: tc.argumentsJson,
                }
                responsesOutputItems.push(doneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "function_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      arguments: "",
                    },
                  }),
                )
                emit(
                  sse("response.function_call_arguments.delta", {
                    type: "response.function_call_arguments.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.function_call_arguments.done", {
                    type: "response.function_call_arguments.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    arguments: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: doneItem,
                  }),
                )
              }
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: tc.index,
                            id: tc.callId,
                            type: "function",
                            function: {
                              name: tc.name,
                              arguments: tc.argumentsJson,
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "tool_use",
                    id: tc.callId,
                    name: tc.name,
                    input: {},
                  },
                }),
              )
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIdx,
                  delta: {
                    type: "input_json_delta",
                    partial_json: tc.argumentsJson,
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "image_generation_started") {
            if (parsed.protocol === "responses") {
              closeReasoningIfOpen()
              closeTextIfOpen()
              const rawKey = String(ev.itemId || `__anon_${activeImageCalls.size}`)
              if (!activeImageCalls.has(rawKey)) {
                const imgItemId = normalizeImageItemId(ev.itemId)
                const outIdx = nextOutputIndex++
                activeImageCalls.set(rawKey, { itemId: imgItemId, outputIndex: outIdx })
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: imgItemId,
                      type: "image_generation_call",
                      status: "in_progress",
                      result: null,
                    },
                  }),
                )
                emit(
                  sse("response.image_generation_call.in_progress", {
                    type: "response.image_generation_call.in_progress",
                    sequence_number: seq++,
                    item_id: imgItemId,
                    output_index: outIdx,
                  }),
                )
                emit(
                  sse("response.image_generation_call.generating", {
                    type: "response.image_generation_call.generating",
                    sequence_number: seq++,
                    item_id: imgItemId,
                    output_index: outIdx,
                  }),
                )
              }
            }
          } else if (ev.type === "image_generation_completed") {
            const cleanB64 = normalizeBase64ImageData(ev.result)
            const rawKey = String(ev.itemId || "")
            let entry = rawKey ? activeImageCalls.get(rawKey) : null
            if (!entry && activeImageCalls.size > 0) {
              const firstKey = activeImageCalls.keys().next().value
              entry = activeImageCalls.get(firstKey)
              activeImageCalls.delete(firstKey)
            } else if (entry && rawKey) {
              activeImageCalls.delete(rawKey)
            }
            const imgItemId = entry?.itemId || normalizeImageItemId(ev.itemId)
            const imgRecord = {
              itemId: imgItemId,
              status: cleanB64 ? "completed" : (ev.status || "failed"),
              result: cleanB64,
              revisedPrompt: ev.revisedPrompt || "",
              failure: ev.failure || null,
            }
            generatedImages.push(imgRecord)
            if (parsed.protocol === "responses") {
              closeReasoningIfOpen()
              closeTextIfOpen()
              let outIdx
              if (entry) {
                outIdx = entry.outputIndex
              } else {
                outIdx = nextOutputIndex++
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: imgItemId,
                      type: "image_generation_call",
                      status: "in_progress",
                      result: null,
                    },
                  }),
                )
                emit(
                  sse("response.image_generation_call.in_progress", {
                    type: "response.image_generation_call.in_progress",
                    sequence_number: seq++,
                    item_id: imgItemId,
                    output_index: outIdx,
                  }),
                )
                emit(
                  sse("response.image_generation_call.generating", {
                    type: "response.image_generation_call.generating",
                    sequence_number: seq++,
                    item_id: imgItemId,
                    output_index: outIdx,
                  }),
                )
              }
              const doneItem = {
                id: imgItemId,
                type: "image_generation_call",
                status: cleanB64 ? "completed" : "failed",
                ...(imgRecord.revisedPrompt ? { revised_prompt: imgRecord.revisedPrompt } : {}),
                result: cleanB64 || null,
              }
              responsesOutputItems.push(doneItem)
              emit(
                sse("response.image_generation_call.completed", {
                  type: "response.image_generation_call.completed",
                  sequence_number: seq++,
                  item_id: imgItemId,
                  output_index: outIdx,
                }),
              )
              emit(
                sse("response.output_item.done", {
                  type: "response.output_item.done",
                  sequence_number: seq++,
                  output_index: outIdx,
                  item: doneItem,
                }),
              )
            }
          } else if (ev.type === "agent_message_completed" && ev.text) {
            fallbackText = ev.text
          } else if (ev.type === "token_usage") {
            usage = ev.usage
          } else if (ev.type === "turn_completed") {
            sawTurnCompleted = true
            usage = ev.usage || usage
            effectiveModel = ev.effectiveModel || effectiveModel
            if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
            if (ev.error) {
              throw new AsbRpcError(ev.error, {
                httpStatus: ev.errorHttpStatus,
                errorType: ev.errorType,
                errorCode: ev.errorCode,
                param: ev.errorParam,
                codexErrorInfo: ev.errorInfo,
                contextWindowExceeded: ev.contextWindowExceeded,
              })
            }
          }
        }

        if (cancelled || streamCtl.signal.aborted) {
          return
        }

        // If upstream coalesced text only into itemCompleted without deltas, emit it now.
        if (!text && fallbackText && toolCalls.length === 0) {
          openTextIfNeeded()
          text = fallbackText
          currentMsgText = fallbackText
          if (parsed.protocol === "responses") {
            emit(
              sse("response.output_text.delta", {
                type: "response.output_text.delta",
                sequence_number: seq++,
                item_id: currentMsgItemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: text,
              }),
            )
          } else if (parsed.protocol === "chat") {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
              }),
            )
          } else if (parsed.protocol === "anthropic") {
            emit(
              sse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicTextIdx,
                delta: { type: "text_delta", text },
              }),
            )
          }
        }

        closeReasoningIfOpen()
        if (!everOpenedText && toolCalls.length === 0 && generatedImages.length === 0) openTextIfNeeded()
        closeTextIfOpen()

        if (sawTurnCompleted && !cancelled && !streamCtl.signal.aborted) {
          saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls, usage)
          onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, generatedImages, threadId })
        }

        if (parsed.protocol === "responses") {
          const doneResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "completed",
            text,
            reasoningText,
            toolCalls,
            generatedImages,
            outputItems: responsesOutputItems,
            msgItemId: currentMsgItemId,
            reasoningItemId: currentReasoningItemId,
            usage,
          })
          emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
            }),
          )
          if (parsed.includeUsage && usage) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                choices: [],
                usage: toChatUsage(usage),
              }),
            )
          }
          emit(sse("", "[DONE]"))
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null },
              usage: toAnthropicUsage(usage),
            }),
          )
          emit(sse("message_stop", { type: "message_stop" }))
        }
      } catch (err) {
        if (cancelled || streamCtl.signal.aborted) {
          return
        }
        closeReasoningIfOpen()
        closeTextIfOpen()
        const info = classifyProtocolError(parsed.protocol, err)
        if (parsed.protocol === "responses") {
          const failedResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "failed",
            text,
            reasoningText,
            toolCalls,
            outputItems: responsesOutputItems,
            msgItemId: currentMsgItemId,
            reasoningItemId: currentReasoningItemId,
            usage,
            error: info.message,
            errorCode: info.code,
          })
          emit(sse("response.failed", { type: "response.failed", sequence_number: seq++, response: failedResp }))
          emit(
            sse("error", {
              type: "error",
              message: info.message,
              code: info.code,
              ...(info.param ? { param: info.param } : {}),
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(sse("error", { type: "error", error: { type: info.type, message: info.message } }))
        } else {
          emit(
            sse("", {
              error: {
                message: info.message,
                type: info.type,
                code: info.code,
                ...(info.param ? { param: info.param } : {}),
              },
            }),
          )
          emit(sse("", "[DONE]"))
        }
      } finally {
        cleanupParentSignal()
        if (keepalive) {
          clearInterval(keepalive)
          keepalive = null
        }
        if (!streamDone) {
          streamDone = true
          await streamGen.return?.().catch?.(() => {})
        }
        try {
          controller.close()
        } catch {}
      }
    },
    cancel() {
      cancelled = true
      cleanupParentSignal()
      if (keepalive) {
        clearInterval(keepalive)
        keepalive = null
      }
      streamCtl.abort()
      if (!streamDone) {
        streamDone = true
        streamGen.return?.().catch?.(() => {})
      }
    },
  })

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}

function detectImageMimeFromBuffer(buf, fallbackMime = "") {
  if (buf && buf.length >= 12) {
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return "image/png"
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg"
    }
    if (
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46 &&
      buf[8] === 0x57 &&
      buf[9] === 0x45 &&
      buf[10] === 0x42 &&
      buf[11] === 0x50
    ) {
      return "image/webp"
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
      return "image/gif"
    }
  }
  const cleanFallback = String(fallbackMime || "").split(";")[0].trim().toLowerCase()
  if (cleanFallback.startsWith("image/")) return cleanFallback
  return "image/png"
}

async function formImageEntryToDataUrl(entry) {
  if (!entry) return null
  if (typeof entry === "string") {
    const trimmed = entry.trim()
    if (!trimmed) return null
    if (/^(data:image\/|https?:\/\/)/i.test(trimmed)) return trimmed
    return `data:image/png;base64,${trimmed.replace(/\s+/g, "")}`
  }
  if (typeof entry.arrayBuffer === "function") {
    const ab = await entry.arrayBuffer()
    const buf = Buffer.from(ab)
    if (buf.length === 0) return null
    const mime = detectImageMimeFromBuffer(buf, entry.type)
    return `data:${mime};base64,${buf.toString("base64")}`
  }
  return null
}

function collectJsonImageUrls(rawVal) {
  const out = []
  const items = Array.isArray(rawVal) ? rawVal : rawVal ? [rawVal] : []
  for (const item of items) {
    if (!item) continue
    if (typeof item === "string") {
      const trimmed = item.trim()
      if (!trimmed) continue
      out.push(/^(data:image\/|https?:\/\/)/i.test(trimmed) ? trimmed : `data:image/png;base64,${trimmed.replace(/\s+/g, "")}`)
    } else if (typeof item === "object") {
      const url = item.image_url || item.url || (typeof item.image === "string" ? item.image : item.image?.url)
      if (typeof url === "string" && url.trim()) {
        out.push(url.trim())
      } else if (typeof item.b64_json === "string" && item.b64_json.trim()) {
        out.push(`data:image/png;base64,${item.b64_json.trim().replace(/\s+/g, "")}`)
      }
    }
  }
  return out
}

/**
 * Parses an OpenAI Images API request (/v1/images/generations or /v1/images/edits)
 * from either application/json or multipart/form-data.
 */
export async function parseImageRequestPayload({ contentType = "", rawBody = null, formData = null, isEdit = false } = {}) {
  const ct = String(contentType || "").toLowerCase()
  let fields = {}
  const inputImages = []
  let maskImage = null

  if (formData || ct.includes("multipart/form-data")) {
    let fd = formData
    if (!fd) {
      try {
        fd = await new Response(rawBody ?? Buffer.alloc(0), {
          headers: { "content-type": contentType },
        }).formData()
      } catch {
        const err = new AsbRpcError("Invalid multipart/form-data request body", {
          httpStatus: 400,
          errorType: "invalid_request_error",
          errorCode: "invalid_multipart_body",
        })
        throw err
      }
    }
    for (const [key, value] of fd.entries()) {
      const lower = String(key || "").toLowerCase()
      if (lower === "image" || lower === "image[]" || lower === "images" || lower === "images[]") {
        const url = await formImageEntryToDataUrl(value)
        if (url) inputImages.push(url)
      } else if (lower === "mask") {
        const url = await formImageEntryToDataUrl(value)
        if (url) maskImage = url
      } else if (typeof value === "string") {
        fields[lower] = value
      }
    }
  } else {
    let bodyText = ""
    if (typeof rawBody === "string") bodyText = rawBody
    else if (rawBody instanceof Uint8Array || Buffer.isBuffer(rawBody)) bodyText = Buffer.from(rawBody).toString("utf8")
    else if (rawBody && typeof rawBody === "object") fields = rawBody

    if (typeof rawBody === "string" || rawBody instanceof Uint8Array || Buffer.isBuffer(rawBody)) {
      try {
        fields = bodyText.trim() ? JSON.parse(bodyText) : {}
      } catch {
        throw new AsbRpcError("Invalid JSON request body", {
          httpStatus: 400,
          errorType: "invalid_request_error",
          errorCode: "invalid_json",
        })
      }
    }
    if (fields && typeof fields === "object") {
      inputImages.push(...collectJsonImageUrls(fields.image))
      inputImages.push(...collectJsonImageUrls(fields.images))
      const masks = collectJsonImageUrls(fields.mask)
      if (masks.length > 0) maskImage = masks[0]
    }
  }

  const rawN = Number(fields.n ?? 1)
  const n = Number.isFinite(rawN) ? Math.max(1, Math.min(4, Math.floor(rawN))) : 1
  const model = stripProviderPrefix(fields.model || DEFAULT_IMAGE_MODEL_ID)

  return {
    isEdit: Boolean(isEdit || inputImages.length > 0),
    model: model || DEFAULT_IMAGE_MODEL_ID,
    prompt: typeof fields.prompt === "string" ? fields.prompt.trim() : "",
    n,
    size: typeof fields.size === "string" ? fields.size.trim() : "",
    quality: typeof fields.quality === "string" ? fields.quality.trim() : "",
    background: typeof fields.background === "string" ? fields.background.trim() : "",
    style: typeof fields.style === "string" ? fields.style.trim() : "",
    outputFormat: typeof fields.output_format === "string" ? fields.output_format.trim().toLowerCase() : "",
    responseFormat: typeof fields.response_format === "string" ? fields.response_format.trim().toLowerCase() : "",
    inputFidelity: typeof fields.input_fidelity === "string" ? fields.input_fidelity.trim().toLowerCase() : "",
    moderation: typeof fields.moderation === "string" ? fields.moderation.trim().toLowerCase() : "",
    gif: fields.gif && typeof fields.gif === "object" && !Array.isArray(fields.gif) ? fields.gif : null,
    inputImages,
    maskImage,
  }
}

function buildImageGenerationInputs(reqData) {
  const developerInstructions = [
    "You are acting strictly as a direct image generation and editing backend.",
    "Immediately invoke your built-in native image generation tool to fulfill the user's request.",
    "Do NOT run shell commands, read files, inspect skills, or ask clarifying questions.",
    "Do NOT claim that an external API key or image model is missing—use your built-in image generation tool directly.",
    "Honor all requested subject details, composition, aspect ratio / size, quality, style, and background constraints.",
    "After the image is generated, end the turn with at most a one-line confirmation.",
  ].join("\n")

  const lines = []
  if (reqData.isEdit && reqData.inputImages.length > 0) {
    lines.push("Edit the attached reference image(s) according to this instruction:")
  } else {
    lines.push("Generate a single image matching this prompt:")
  }
  lines.push(reqData.prompt)

  const constraints = []
  if (reqData.size && reqData.size.toLowerCase() !== "auto") {
    const m = reqData.size.match(/^(\d+)\s*x\s*(\d+)$/i)
    if (m) {
      const w = Number(m[1])
      const h = Number(m[2])
      const orient = w > h ? "landscape" : h > w ? "portrait" : "square"
      constraints.push(`Size / aspect ratio: ${w}x${h} (${orient})`)
    } else {
      constraints.push(`Size: ${reqData.size}`)
    }
  }
  if (reqData.quality && reqData.quality.toLowerCase() !== "auto") {
    constraints.push(`Quality: ${reqData.quality}`)
  }
  if (reqData.background && reqData.background.toLowerCase() !== "auto") {
    constraints.push(
      reqData.background.toLowerCase() === "transparent"
        ? "Background: transparent (PNG with alpha transparency)"
        : `Background: ${reqData.background}`,
    )
  }
  if (reqData.style) {
    constraints.push(`Style: ${reqData.style}`)
  }
  if (reqData.inputFidelity) {
    constraints.push(`Input fidelity: ${reqData.inputFidelity}`)
  }
  if (reqData.maskImage) {
    constraints.push("Mask: the final attached image is an edit mask; modify only the masked/transparent region and preserve the rest.")
  }
  if (constraints.length > 0) {
    lines.push("", "Constraints:", ...constraints.map((c) => `- ${c}`))
  }

  const inputItems = []
  for (const url of reqData.inputImages || []) {
    inputItems.push({ image: { image: { url } } })
  }
  if (reqData.maskImage) {
    inputItems.push({ image: { image: { url: reqData.maskImage } } })
  }
  inputItems.push({ text: { text: lines.join("\n") } })

  return { developerInstructions, inputItems }
}

function sumUsage(a, b) {
  if (!a) return b || null
  if (!b) return a
  return {
    inputTokens: Number(a.inputTokens || 0) + Number(b.inputTokens || 0),
    cachedInputTokens: Number(a.cachedInputTokens || 0) + Number(b.cachedInputTokens || 0),
    cacheWriteInputTokens: Number(a.cacheWriteInputTokens || 0) + Number(b.cacheWriteInputTokens || 0),
    outputTokens: Number(a.outputTokens || 0) + Number(b.outputTokens || 0),
    reasoningOutputTokens: Number(a.reasoningOutputTokens || 0) + Number(b.reasoningOutputTokens || 0),
    totalTokens: Number(a.totalTokens || 0) + Number(b.totalTokens || 0),
  }
}

/**
 * Executes an OpenAI Images API (/v1/images/generations or /v1/images/edits) request:
 * 1. Primary: direct Codex native endpoint (https://chatgpt.com/backend-api/codex/images/* -> gpt-image-2-codex,
 *    independent 24h imagegen_premium quota pool, native transparent PNG & JSON edits).
 * 2. Fallback: DotCloud aeon_child native built-in image_gen tool when direct is blocked/unavailable
 *    (Cloudflare 403, HTML interstitial, 404/405, 5xx, network error, or empty payload).
 */
export async function executeImageGenerationRequest(
  reqData,
  cred,
  {
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    serviceTier = null,
    backendModel = "",
    imageRoute = "auto",
    allowAutoDotFallback = true,
    directGenerationsUrl,
    directEditsUrl,
    onComplete,
  } = {},
) {
  if (!reqData?.prompt) {
    return Response.json(
      {
        error: {
          message: "Missing required parameter: 'prompt'.",
          type: "invalid_request_error",
          param: "prompt",
          code: "missing_required_parameter",
        },
      },
      { status: 400 },
    )
  }
  if (reqData.isEdit && (!Array.isArray(reqData.inputImages) || reqData.inputImages.length === 0)) {
    return Response.json(
      {
        error: {
          message: "Missing required parameter: 'image' for image edits.",
          type: "invalid_request_error",
          param: "image",
          code: "missing_required_parameter",
        },
      },
      { status: 400 },
    )
  }

  const targetCount = Math.max(1, Math.min(4, Number(reqData.n || 1)))
  const reportedModel = reqData.model || DEFAULT_IMAGE_MODEL_ID
  const normalizedRoute = String(imageRoute || "auto").trim().toLowerCase()
  const tryDirect = normalizedRoute !== "dot" && normalizedRoute !== "aeon"
  const allowFallback =
    normalizedRoute === "dot" ||
    normalizedRoute === "aeon" ||
    (normalizedRoute !== "direct" && allowAutoDotFallback)
  const fallbackReason = tryDirect ? "direct_failed" : "dot_route"

  if (tryDirect) {
    try {
      const direct = await callDirectCodexImages(cred, reqData, {
        fetchImpl,
        signal,
        ...(directGenerationsUrl ? { generationsUrl: directGenerationsUrl } : {}),
        ...(directEditsUrl ? { editsUrl: directEditsUrl } : {}),
      })
      const p = direct.payload
      const cleanedData = []
      for (const item of p.data || []) {
        const cleanB64 = normalizeBase64ImageData(item?.b64_json)
        if (!cleanB64) continue
        cleanedData.push({
          b64_json: cleanB64,
          ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {}),
          ...(item.generation_id ? { generation_id: item.generation_id } : {}),
        })
      }
      if (cleanedData.length > 0) {
        const directUsage =
          p.usage && typeof p.usage === "object"
            ? {
                inputTokens: Number(p.usage.input_tokens || 0),
                cachedInputTokens: Number(p.usage.input_tokens_details?.cached_tokens || 0),
                cacheWriteInputTokens: 0,
                outputTokens: Number(p.usage.output_tokens || 0),
                reasoningOutputTokens: 0,
                totalTokens:
                  Number(p.usage.total_tokens || 0) ||
                  Number(p.usage.input_tokens || 0) + Number(p.usage.output_tokens || 0),
              }
            : null
        onComplete?.({
          model: reportedModel,
          backendModel: p.model || "gpt-image-2-codex",
          usage: directUsage,
          count: cleanedData.length,
          route: "direct",
        })
        return Response.json({
          created: Number(p.created || Math.floor(Date.now() / 1000)),
          data: cleanedData.slice(0, targetCount),
          model: p.model || reportedModel,
          output_format: p.output_format || "png",
          ...(p.size ? { size: p.size } : reqData.size ? { size: reqData.size } : {}),
          ...(p.quality ? { quality: p.quality } : reqData.quality ? { quality: reqData.quality } : {}),
          ...(p.background ? { background: p.background } : reqData.background ? { background: reqData.background } : {}),
          ...(p.usage ? { usage: p.usage } : {}),
        })
      }
      if (!allowFallback) {
        return Response.json(
          {
            error: {
              message: "Direct Codex Images response contained no valid base64 image data.",
              type: "server_error",
              code: "image_generation_empty",
            },
          },
          { status: 502 },
        )
      }
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") throw err
      if (!allowFallback || !err?.allowDotFallback) {
        if (normalizedRoute !== "direct" && err?.allowDotFallback && !allowAutoDotFallback) {
          console.log(`[image] dot_fallback_blocked status=${err.httpStatus || ""}`)
        }
        return buildProtocolErrorResponse("chat", err)
      }
      // Fall through cleanly to DotCloud aeon_child native image_gen
    }
  }

  const effectiveBackend = stripProviderPrefix(
    backendModel || (isImageGenerationModel(reqData.model) ? resolveImageBackendModel(reqData.model) : reqData.model),
  )
  console.log(`[image] route=aeon_child reason=${fallbackReason} model=${effectiveBackend}`)
  const resolvedServiceTier = normalizeServiceTier(serviceTier, null)
  const { developerInstructions, inputItems } = buildImageGenerationInputs(reqData)

  const runSingleGenerationTurn = async () => {
    const images = []
    let assistantText = ""
    let fallbackText = ""
    let failureMsg = ""
    let usage = null
    let effectiveModel = effectiveBackend
    let turnError = null
    let turnErrorInfo = null
    let turnErrorHttpStatus
    let turnErrorType = null
    let turnErrorCode = null
    let turnErrorParam = null
    let turnContextExceeded = false

    for await (const ev of executeAeonChildStream(cred, {
      model: effectiveBackend,
      effort: "low",
      serviceTier: resolvedServiceTier,
      inputItems,
      developerInstructions,
      reasoningSummary: false,
      warmPool: false,
      sessionManager,
      fetchImpl,
      signal,
    })) {
      if (ev.type === "image_generation_completed") {
        const cleanB64 = normalizeBase64ImageData(ev.result)
        if (cleanB64) {
          images.push({
            b64_json: cleanB64,
            ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}),
          })
        } else if (ev.failure) {
          failureMsg = typeof ev.failure === "string" ? ev.failure : JSON.stringify(ev.failure)
        }
      } else if (ev.type === "text_delta") {
        assistantText += ev.delta
      } else if (ev.type === "agent_message_completed" && ev.text) {
        fallbackText = ev.text
      } else if (ev.type === "token_usage" && ev.usage) {
        usage = ev.usage
      } else if (ev.type === "turn_completed") {
        usage = ev.usage || usage
        effectiveModel = ev.effectiveModel || effectiveModel
        turnError = ev.error
        turnErrorInfo = ev.errorInfo || null
        turnErrorHttpStatus = ev.errorHttpStatus
        turnErrorType = ev.errorType || null
        turnErrorCode = ev.errorCode || null
        turnErrorParam = ev.errorParam || null
        turnContextExceeded = Boolean(ev.contextWindowExceeded)
      }
    }

    if (turnError) {
      throw new AsbRpcError(turnError, {
        httpStatus: turnErrorHttpStatus,
        errorType: turnErrorType,
        errorCode: turnErrorCode,
        param: turnErrorParam,
        codexErrorInfo: turnErrorInfo,
        contextWindowExceeded: turnContextExceeded,
      })
    }

    return {
      images,
      assistantText: assistantText || fallbackText,
      failureMsg,
      usage,
      effectiveModel,
    }
  }

  let first
  try {
    first = await runSingleGenerationTurn()
  } catch (err) {
    if (signal?.aborted) throw err
    return buildProtocolErrorResponse("chat", err)
  }

  const collected = [...first.images]
  let totalUsage = first.usage

  if (collected.length > 0 && collected.length < targetCount && !signal?.aborted) {
    const remaining = targetCount - collected.length
    const extras = await Promise.allSettled(Array.from({ length: remaining }, () => runSingleGenerationTurn()))
    for (const r of extras) {
      if (r.status === "fulfilled") {
        totalUsage = sumUsage(totalUsage, r.value.usage)
        for (const img of r.value.images) {
          if (collected.length < targetCount) collected.push(img)
        }
      }
    }
  }

  if (collected.length === 0) {
    const detail = String(first.failureMsg || first.assistantText || "").trim()
    const isPolicyRefusal = /safety|policy|violat|content_policy|cannot generate|can't generate|unable to generate|refus/i.test(detail)
    return Response.json(
      {
        error: {
          message: detail || "Codex Cloud turn completed without returning a generated image.",
          type: isPolicyRefusal ? "invalid_request_error" : "server_error",
          code: isPolicyRefusal ? "content_policy_violation" : "image_generation_empty",
        },
      },
      { status: isPolicyRefusal ? 400 : 502 },
    )
  }

  onComplete?.({
    model: reportedModel,
    backendModel: first.effectiveModel || effectiveBackend,
    usage: totalUsage,
    count: collected.length,
    route: "aeon_child",
  })

  return Response.json({
    created: Math.floor(Date.now() / 1000),
    data: collected.slice(0, targetCount),
    output_format: "png",
    ...(reqData.size ? { size: reqData.size } : {}),
    ...(reqData.quality ? { quality: reqData.quality } : {}),
    ...(reqData.background ? { background: reqData.background } : {}),
    ...(totalUsage ? { usage: toResponsesUsage(totalUsage) } : {}),
  })
}

export function buildModelsListResponse(models, { maxContextWindow = false } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: now,
      owned_by: "codex-aeon",
      display_name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      context_length: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      max_output_tokens: m.output || 128000,
      ...(m.imageOutput
        ? {
            type: "image",
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
            supported_reasoning_efforts: [],
            supported_service_tiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : [],
          }
        : {
            supported_reasoning_efforts: m.efforts || ["low", "medium", "high", "xhigh", "max"],
            supported_service_tiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : ["fast"],
          }),
    })),
  }
}
