import assert from "node:assert/strict"
import test from "node:test"
import { ensureOrbitNativeSidecar, resetOrbitNativeSidecarState } from "../lib/orbit-native-sidecar.mjs"

test("ensureOrbitNativeSidecar respawns when a previously started sidecar is no longer healthy", async () => {
  resetOrbitNativeSidecarState()
  let starts = 0
  let alive = false
  const start = async () => { starts += 1; alive = true }
  const isHealthy = async () => alive

  await ensureOrbitNativeSidecar({ port: 15991 }, { start, isHealthy })
  assert.equal(starts, 1)

  await ensureOrbitNativeSidecar({ port: 15991 }, { start, isHealthy })
  assert.equal(starts, 1, "healthy sidecar must not be restarted")

  alive = false
  await ensureOrbitNativeSidecar({ port: 15991 }, { start, isHealthy })
  assert.equal(starts, 2, "dead sidecar must be respawned")
  resetOrbitNativeSidecarState()
})

test("ensureOrbitNativeSidecar shares one in-flight start and retries after a failed start", async () => {
  resetOrbitNativeSidecarState()
  let starts = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const start = async () => { starts += 1; await gate }
  const a = ensureOrbitNativeSidecar({ port: 15992 }, { start, isHealthy: async () => true })
  const b = ensureOrbitNativeSidecar({ port: 15992 }, { start, isHealthy: async () => true })
  release()
  await Promise.all([a, b])
  assert.equal(starts, 1)

  resetOrbitNativeSidecarState()
  let fail = true
  const flaky = async () => { starts += 1; if (fail) throw new Error("boom") }
  await assert.rejects(() => ensureOrbitNativeSidecar({ port: 15993 }, { start: flaky, isHealthy: async () => false }), /boom/)
  fail = false
  await ensureOrbitNativeSidecar({ port: 15993 }, { start: flaky, isHealthy: async () => false })
  assert.equal(starts, 3)
  resetOrbitNativeSidecarState()
})
