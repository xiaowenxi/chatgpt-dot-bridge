import test from "node:test";
import assert from "node:assert/strict";
import { CodexAeonPlugin } from "../index.mjs";
import {
  executeOrbitRequest,
  nonTextInput,
} from "../lib/orbit-client.mjs";

test("tool declarations and media parts require non-text handling", () => {
  for (const key of ["tools", "functions"]) {
    assert.equal(nonTextInput("chat", { [key]: [{ name: "lookup" }] }), "tools");
  }

  for (const [protocol, type] of [
    ["chat", "image_url"],
    ["responses", "input_image"],
    ["responses", "input_file"],
    ["chat", "file"],
    ["anthropic", "image"],
    ["anthropic", "document"],
  ]) {
    const key = protocol === "responses" ? "input" : "messages";
    const part = { type };
    const reason = ["input_file", "file", "document"].includes(type) ? "files" : "images";
    assert.equal(nonTextInput(protocol, {
      [key]: [{ role: "user", content: [{ type: "text", text: "describe" }, part] }],
    }), reason);
    if (protocol === "responses") {
      assert.equal(nonTextInput(protocol, { input: [part] }), reason);
    }
  }

  assert.equal(nonTextInput("chat", {
    tools: [], messages: [{ role: "user", content: "ping" }],
  }), "");
  assert.equal(nonTextInput("responses", { input: "ping" }), "");
});

test("Orbit usage returns empty quota windows without fetching rate limits", async t => {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_1", chatgpt_plan_type: "plus" },
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    "c2ln",
  ].join(".");
  const hooks = await CodexAeonPlugin({
    magpie: { option: (_id, key) => key === "orbit_mode" ? false : undefined },
  }, { localProxy: false });
  const fetchMock = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected fetch during Orbit usage lookup");
  });
  const usage = await hooks.auth.usage(async () => ({
    type: "api", key: token, access: token, accountId: "acct", metadata: {},
  }), {}, {});
  assert.deepEqual(usage.windows, []);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("Anthropic streaming forwards Orbit deltas and finishes the message", async () => {
  const client = {
    async chat({ onDelta }) {
      onDelta?.("PO");
      onDelta?.("NG");
      return { text: "PONG" };
    },
  };
  const response = await executeOrbitRequest({
    protocol: "anthropic",
    body: { stream: true, messages: [{ role: "user", content: "ping" }] },
    client,
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split("\n\n").map(frame => {
    const data = frame.split("\n").find(line => line.startsWith("data: "));
    return JSON.parse(data.slice(6));
  });
  assert.deepEqual(events.filter(event => event.type === "content_block_delta")
    .map(event => event.delta.text), ["PO", "NG"]);
  assert.equal(events.at(-1).type, "message_stop");
});
