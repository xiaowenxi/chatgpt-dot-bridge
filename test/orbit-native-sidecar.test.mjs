import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_ORBIT_NATIVE_PORT,
  SIDECAR_PATH,
  orbitNativeRequestInfo,
  resolveOrbitNativePort,
} from "../lib/orbit-native-sidecar.mjs"
import {
  DEFAULT_MAX_SESSIONS,
  DEFAULT_SESSION_TTL_MS,
  createSessionStore,
  evictSession,
  findSession,
  registerSessionResponse,
  resolveMaxSessions,
  resolveSessionTtlMs,
  sweepSessions,
} from "../lib/orbit-native-server.mjs"

test("recognizes gpt-6.3 tools and images", () => {
  const tools = orbitNativeRequestInfo({
    model: "codex-aeon/gpt-6.3-astra",
    tools: [{ type: "function", name: "local__exec_command" }],
  })
  assert.equal(tools.enabled, true)
  assert.equal(tools.hasTools, true)
  assert.equal(tools.imageCount, 0)

  const images = orbitNativeRequestInfo({
    model: "gpt-6.3-astra",
    input: [{
      role: "user",
      type: "input_image",
      image_url: "data:image/png;base64,AAAA",
    }],
  })
  assert.equal(images.enabled, true)
  assert.equal(images.hasTools, false)
  assert.equal(images.imageCount, 1)
})

test("leaves other models and plain text on the existing path", () => {
  assert.equal(orbitNativeRequestInfo({
    model: "gpt-5.4",
    tools: [{ type: "function", name: "local__exec_command" }],
  }).enabled, false)

  assert.equal(orbitNativeRequestInfo({
    model: "gpt-6.3-astra",
    input: "hello",
  }).enabled, false)
})

test("SIDECAR_PATH lives under packaged lib/ directory", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"))
  const relative = path.relative(repoRoot, SIDECAR_PATH).replaceAll("\\", "/")
  assert.equal(relative, "lib/orbit-native-server.mjs")
  assert.equal(fs.existsSync(SIDECAR_PATH), true)
  assert.equal(pkg.files.includes("lib"), true)
})

test("resolveOrbitNativePort, resolveSessionTtlMs, and resolveMaxSessions validate overrides", () => {
  assert.equal(resolveOrbitNativePort(undefined), DEFAULT_ORBIT_NATIVE_PORT)
  assert.equal(resolveOrbitNativePort(""), 14332)
  assert.equal(resolveOrbitNativePort("14352"), 14352)
  assert.equal(resolveOrbitNativePort(15001), 15001)
  assert.equal(resolveOrbitNativePort("0"), 14332)
  assert.equal(resolveOrbitNativePort("65536"), 14332)
  assert.equal(resolveOrbitNativePort("-9"), 14332)
  assert.equal(resolveOrbitNativePort("14332abc"), 14332)

  assert.equal(resolveSessionTtlMs(undefined), DEFAULT_SESSION_TTL_MS)
  assert.equal(resolveSessionTtlMs("60000"), 60000)
  assert.equal(resolveSessionTtlMs("999"), DEFAULT_SESSION_TTL_MS)
  assert.equal(resolveSessionTtlMs("bad"), DEFAULT_SESSION_TTL_MS)

  assert.equal(resolveMaxSessions(undefined), DEFAULT_MAX_SESSIONS)
  assert.equal(resolveMaxSessions("8"), 8)
  assert.equal(resolveMaxSessions("0"), DEFAULT_MAX_SESSIONS)
  assert.equal(resolveMaxSessions("bad"), DEFAULT_MAX_SESSIONS)
})

function makeMockSession({ id, model = "gpt-6.3-astra", lastActiveAt = 1000, activeRequests = 0, closed = false } = {}) {
  const s = {
    threadId: id,
    model,
    lastActiveAt,
    createdAt: lastActiveAt,
    activeRequests,
    closed,
    closeCalls: 0,
    responseIds: new Set(),
    callIds: new Set(),
    close() {
      this.closed = true
      this.closeCalls += 1
    },
  }
  return s
}

test("findSession ignores closed sessions and evictSession removes all response and call mappings", () => {
  const store = createSessionStore()
  const s1 = makeMockSession({ id: "thr_1", lastActiveAt: 1000 })
  registerSessionResponse(s1, "resp_1", [{ callId: "call_1" }, { callId: "call_2" }], store, 1000)
  registerSessionResponse(s1, "resp_2", [], store, 2000)

  assert.equal(findSession({ previous_response_id: "resp_2" }, [], "gpt-6.3-astra", store), s1)
  assert.equal(findSession({}, [{ callId: "call_1" }], "gpt-6.3-astra", store), s1)

  s1.closed = true
  assert.equal(findSession({ previous_response_id: "resp_2" }, [], "gpt-6.3-astra", store), null)
  assert.equal(findSession({}, [{ callId: "call_1" }], "gpt-6.3-astra", store), null)

  assert.equal(evictSession(s1, "closed", store), true)
  assert.equal(s1.closeCalls, 1)
  assert.equal(store.sessions.size, 0)
  assert.equal(store.byResponse.size, 0)
  assert.equal(store.byCall.size, 0)
})

test("sweepSessions evicts closed and idle-expired sessions, preserves active in-flight requests, and enforces maxSessions", () => {
  const store = createSessionStore()
  const activeOld = makeMockSession({ id: "thr_active", lastActiveAt: 1000, activeRequests: 1 })
  const closedIdle = makeMockSession({ id: "thr_closed", lastActiveAt: 9000, closed: true })
  const expiredIdle = makeMockSession({ id: "thr_expired", lastActiveAt: 2000 })
  const freshOldest = makeMockSession({ id: "thr_fresh_1", lastActiveAt: 8000 })
  const freshNewest = makeMockSession({ id: "thr_fresh_2", lastActiveAt: 9500 })

  registerSessionResponse(activeOld, "resp_active", [{ callId: "c_active" }], store, 1000)
  registerSessionResponse(closedIdle, "resp_closed", [{ callId: "c_closed" }], store, 9000)
  registerSessionResponse(expiredIdle, "resp_expired", [{ callId: "c_expired" }], store, 2000)
  registerSessionResponse(freshOldest, "resp_f1", [{ callId: "c_f1" }], store, 8000)
  registerSessionResponse(freshNewest, "resp_f2", [{ callId: "c_f2" }], store, 9500)

  const evicted = sweepSessions({
    now: 10000,
    idleTtlMs: 5000,
    maxSessions: 2,
    store,
  })

  const reasons = Object.fromEntries(evicted.map(item => [item.session.threadId, item.reason]))
  assert.deepEqual(reasons, {
    thr_closed: "closed",
    thr_expired: "idle_ttl",
    thr_fresh_1: "max_sessions",
  })

  assert.equal(store.sessions.has(activeOld), true)
  assert.equal(store.sessions.has(freshNewest), true)
  assert.equal(store.sessions.size, 2)
  assert.equal(store.byResponse.has("resp_active"), true)
  assert.equal(store.byResponse.has("resp_f2"), true)
  assert.equal(store.byResponse.size, 2)
  assert.equal(store.byCall.has("c_active"), true)
  assert.equal(store.byCall.has("c_f2"), true)
  assert.equal(store.byCall.size, 2)
})
