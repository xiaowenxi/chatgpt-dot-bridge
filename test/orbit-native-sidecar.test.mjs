import assert from "node:assert/strict"
import test from "node:test"
import { orbitNativeRequestInfo } from "../lib/orbit-native-sidecar.mjs"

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
    model: "gpt-6.2-astra",
    tools: [{ type: "function", name: "local__exec_command" }],
  }).enabled, false)

  assert.equal(orbitNativeRequestInfo({
    model: "gpt-6.3-astra",
    input: "hello",
  }).enabled, false)
})
