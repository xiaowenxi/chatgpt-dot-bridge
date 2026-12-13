import test from "node:test";
import assert from "node:assert/strict";
import {
  applyOrbitTurnOptions,
  buildAddUserMessageParams,
  buildThreadStartParams,
  getSharedOrbitClient,
} from "../lib/orbit-client.mjs";
import { resolveEffort } from "../lib/orbit-native-server.mjs";

test("applyOrbitTurnOptions adds valid serviceTier and model_context_window without mutating base params", () => {
  const base = buildThreadStartParams("gpt-6.2-astra", "max");
  const out = applyOrbitTurnOptions(base, { serviceTier: "fast", contextWindow: 872000 });

  assert.equal(out.serviceTier, "fast");
  assert.equal(out.config.model_context_window, 872000);
  assert.equal(out.config.model_reasoning_effort, "max");
  assert.deepEqual(out.config.responsesapi_client_metadata, { aeon_kind: "orbit" });
  assert.equal("serviceTier" in base, false);
  assert.equal("model_context_window" in base.config, false);

  for (const tier of ["fast", "flex", "ultrafast"]) {
    const res = applyOrbitTurnOptions(base, { serviceTier: tier, contextWindow: "1" });
    assert.equal(res.serviceTier, tier);
    assert.equal(res.config.model_context_window, 1);
  }
});

test("applyOrbitTurnOptions ignores invalid serviceTier and contextWindow values", () => {
  const base = buildThreadStartParams("gpt-6.2-astra", "medium");
  const invalidCases = [
    { serviceTier: null, contextWindow: null },
    { serviceTier: "turbo", contextWindow: 0 },
    { serviceTier: "", contextWindow: -1 },
    { serviceTier: 123, contextWindow: 872001 },
    { serviceTier: "standard", contextWindow: 123.45 },
    { serviceTier: undefined, contextWindow: "872000px" },
    { serviceTier: "   ", contextWindow: true },
  ];
  for (const opts of invalidCases) {
    const out = applyOrbitTurnOptions(base, opts);
    assert.equal("serviceTier" in out, false);
    assert.equal("model_context_window" in out.config, false);
  }
});

test("buildAddUserMessageParams includes serviceTier only when valid", () => {
  const withTier = buildAddUserMessageParams({
    threadId: "t1", model: "gpt-6.2-astra", text: "hi", serviceTier: "flex",
  });
  assert.equal(withTier.serviceTier, "flex");

  const withoutTier = buildAddUserMessageParams({
    threadId: "t1", model: "gpt-6.2-astra", text: "hi", serviceTier: "invalid",
  });
  assert.equal("serviceTier" in withoutTier, false);
});

test("resolveEffort prioritizes body.reasoning.effort over x-orbit-effort over medium", () => {
  assert.equal(resolveEffort({ reasoning: { effort: "high" } }, "max"), "high");
  assert.equal(resolveEffort({}, "max"), "max");
  assert.equal(resolveEffort({ reasoning: { effort: "invalid" } }, "xhigh"), "xhigh");
  assert.equal(resolveEffort({ reasoning: { effort: "invalid" } }, "invalid"), "medium");
  assert.equal(resolveEffort({}), "medium");
});

test("getSharedOrbitClient resets threadId when serviceTier or contextWindow changes", () => {
  const cred = { accountId: "acct-passthrough-test", accessToken: "tok-1" };
  const c1 = getSharedOrbitClient(cred, { effort: "max", serviceTier: "fast", contextWindow: 872000 });
  c1.threadId = "thr_1";
  assert.equal(getSharedOrbitClient(cred, { effort: "max", serviceTier: "fast", contextWindow: 872000 }), c1);
  assert.equal(c1.threadId, "thr_1");

  getSharedOrbitClient(cred, { effort: "max", serviceTier: "flex", contextWindow: 872000 });
  assert.equal(c1.threadId, null);

  c1.threadId = "thr_2";
  getSharedOrbitClient(cred, { effort: "max", serviceTier: "flex", contextWindow: null });
  assert.equal(c1.threadId, null);
});

test("extended native effort requires an explicit opt-in and 6.3 Astra", t => {
  const key = "CHATGPT_DOT_ORBIT_EXTENDED_EFFORT";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  for (const effort of ["ultra", "persistent"]) {
    const body = { model: "gpt-6.3-astra", reasoning: { effort } };
    delete process.env[key];
    assert.equal(resolveEffort(body), "max");
    process.env[key] = "1";
    assert.equal(resolveEffort(body), effort);
    assert.equal(resolveEffort({ model: body.model }, effort), effort);
    assert.equal(resolveEffort({ ...body, model: "gpt-6.2-sol" }), "max");
  }
});
