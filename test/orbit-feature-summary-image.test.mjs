import test from "node:test"
import assert from "node:assert/strict"
import { buildReasoningItem } from "../experiments/native-tools/server.mjs"
import { executeImageGenerationRequest } from "../lib/translator.mjs"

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

function createThrowingSessionManager() {
  return new Proxy(
    {},
    {
      get() {
        return () => {
          throw new Error("sessionManager must not be called")
        }
      },
    },
  )
}

function create503Fetch() {
  return async () =>
    new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
      status: 503,
      headers: { "content-type": "application/json" },
    })
}

test("executeImageGenerationRequest does not fall back to aeon_child when allowAutoDotFallback is false", async () => {
  const res = await executeImageGenerationRequest(
    { prompt: "a red apple", model: "gpt-image-1.5" },
    { accessToken: "test-token", accountId: "acct_test" },
    {
      fetchImpl: create503Fetch(),
      sessionManager: createThrowingSessionManager(),
      imageRoute: "auto",
      allowAutoDotFallback: false,
    },
  )
  assert.equal(res.status, 503)
})

test("executeImageGenerationRequest does not fall back to aeon_child when imageRoute is direct", async () => {
  const res = await executeImageGenerationRequest(
    { prompt: "a red apple", model: "gpt-image-1.5" },
    { accessToken: "test-token", accountId: "acct_test" },
    {
      fetchImpl: create503Fetch(),
      sessionManager: createThrowingSessionManager(),
      imageRoute: "direct",
    },
  )
  assert.equal(res.status, 503)
})
