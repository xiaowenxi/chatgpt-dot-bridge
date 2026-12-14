import test from "node:test"
import assert from "node:assert/strict"
import { buildReasoningItem } from "../lib/orbit-native-server.mjs"
import { orbitRoute } from "../lib/orbit-native-sidecar.mjs"

test("buildReasoningItem builds OpenAI reasoning item and filters empty parts", () => {
  assert.deepEqual(buildReasoningItem("rs_1", ["step one", "", "step two"]), {
    id: "rs_1",
    type: "reasoning",
    summary: [
      { type: "summary_text", text: "step one" },
      { type: "summary_text", text: "step two" },
    ],
  })
  assert.deepEqual(buildReasoningItem("rs_empty", []), {
    id: "rs_empty",
    type: "reasoning",
    summary: [],
  })
})

test("image output models are blocked while Responses image input uses the Orbit bridge", () => {
  for (const model of ["gpt-image-2", "codex-aeon/gpt-image-2-codex", "gpt-image-1.5"]) {
    assert.equal(orbitRoute("responses", { model }).blocked.error.code, "image_generation_disabled")
  }
  const body = {
    model: "gpt-6.2-astra",
    input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }],
  }
  assert.equal(orbitRoute("responses", body).native, true)
  body.tools = [{ type: "function", name: "lookup" }]
  assert.equal(orbitRoute("responses", body).native, true)
  body.input.push({ type: "input_file", file_id: "file-1" })
  assert.match(orbitRoute("responses", body).blocked.error.message, /reason=files/)
})
