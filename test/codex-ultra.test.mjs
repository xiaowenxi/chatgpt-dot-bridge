import assert from "node:assert/strict"
import test from "node:test"
import { detectCodexUltra } from "../lib/codex-ultra.mjs"

const active = "<multi_agent_mode>Proactive multi-agent delegation is active. Delegate when useful.</multi_agent_mode>"
const mode = { role: "developer", content: [{ type: "input_text", text: "  " + active }] }
const root = { role: "developer", content: "<multi_agent_role>You are `/root`, the primary agent.</multi_agent_role>" }
const worker = {
  role: "developer",
  content: [{ type: "text", text: "<multi_agent_role>You are `/root/worker`, a subagent.</multi_agent_role>" }],
}
const enabled = { ultra: true, reason: "proactive_mode_root" }

test("Codex Ultra recognizes the root agent and accepts a missing role", () => {
  assert.deepEqual(detectCodexUltra({ input: [root, mode] }), enabled)
  assert.deepEqual(detectCodexUltra({ input: [{ role: "developer", content: active }] }), enabled)
})

test("Codex Ultra checks the last role and requires the exact root name and comma", () => {
  const subagent = { ultra: false, reason: "subagent" }
  assert.deepEqual(detectCodexUltra({ input: [root, mode, worker] }), subagent)
  assert.deepEqual(detectCodexUltra({ input: [worker, mode, root] }), enabled)
  for (const role of ["You are `/helper`,", "You are `/root` on this team"]) {
    const message = { role: "developer", content: `<multi_agent_role>${role}</multi_agent_role>` }
    assert.deepEqual(detectCodexUltra({ input: [mode, message] }), subagent)
  }
})

test("Codex Ultra follows the last mode instruction", () => {
  const off = { role: "developer", content: "\n<multi_agent_mode>Delegation is disabled.</multi_agent_mode>" }
  assert.deepEqual(detectCodexUltra({ input: [mode, off, root] }), { ultra: false, reason: "mode_off" })
  assert.deepEqual(detectCodexUltra({ input: [off, mode] }), enabled)
})

test("Codex Ultra only recognizes tags at the start of developer text", () => {
  const missing = { ultra: false, reason: "no_mode" }
  assert.deepEqual(detectCodexUltra({ input: [root] }), missing)
  assert.deepEqual(detectCodexUltra({ input: active }), missing)
  assert.deepEqual(detectCodexUltra({
    instructions: active,
    input: [
      { role: "user", content: active },
      { role: "assistant", content: active },
      { type: "function_call_output", output: active },
      { role: "developer", content: "Example:\n" + active },
      { role: "developer", content: [{ type: "output_text", text: active }] },
    ],
  }), missing)
})

test("Magpie promotes only eligible Astra Responses requests and logs each promotion once", async t => {
  const { CodexAeonPlugin } = await import("../index.mjs")
  const { OrbitClient } = await import("../lib/orbit-client.mjs")
  const options = {}
  const magpie = { option: (_id, key) => options[key] }
  const hooks = await CodexAeonPlugin({ magpie }, { localProxy: false })
  assert.equal(hooks.auth.options.find(option => option.key === "codex_ultra_detect").default, true)
  assert.equal(hooks.auth.options.find(option => option.key === "astra_always_ultra").default, false)
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test-token", accountId: "acct_test" }))
  const efforts = []
  t.mock.method(OrbitClient.prototype, "chat", async function () {
    efforts.push(this.effort)
    return { text: "PONG" }
  })
  const logs = []
  t.mock.method(console, "log", line => logs.push(line))
  const user = { role: "user", content: "ping" }
  const astra = { model: "codex-aeon/gpt-6.3-astra", reasoning: { effort: "max" }, input: [mode, user] }

  async function check(body, expected, reason, headers = {}) {
    logs.length = 0
    efforts.length = 0
    const response = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
      method: "POST", headers, body: JSON.stringify(body),
    })
    assert.equal((await response.json()).output_text, "PONG")
    assert.deepEqual(efforts, [expected])
    const promotions = logs.filter(line => line.includes("识别为 Codex Ultra"))
    assert.deepEqual(promotions, reason ? [`[orbit] 识别为 Codex Ultra：请求 max，实际 ultra（依据 ${reason}）`] : [])
  }

  await check(astra, "ultra", "proactive_mode_root")
  await check({ ...astra, input: [user] }, "max")
  await check({ ...astra, input: [mode, worker, user] }, "max")
  await check({ ...astra, model: "gpt-6.2-sol" }, "max")
  const fallback = { ...astra, reasoning: undefined }
  const maxHeader = { "x-codex-reasoning-effort": "max" }
  await check(fallback, "ultra", "proactive_mode_root", maxHeader)
  options.max_effort = true
  await check(fallback, "ultra", "proactive_mode_root")
  await check(fallback, "high", undefined, { "x-codex-reasoning-effort": "high" })
  options.codex_ultra_detect = false
  await check(astra, "max")
  options.astra_always_ultra = true
  await check({ ...astra, input: [user] }, "ultra", "astra_always_ultra")
  options.codex_ultra_detect = true
  await check(astra, "ultra", "astra_always_ultra")
  await check({ ...astra, input: [mode, worker, user] }, "ultra", "astra_always_ultra")
  await check({ ...astra, reasoning: { effort: "high" } }, "high", undefined, maxHeader)
  await check({ ...astra, model: "gpt-6.2-sol" }, "max")
})
