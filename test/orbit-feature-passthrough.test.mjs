import test from "node:test";
import assert from "node:assert/strict";
import {
  applyOrbitTurnOptions,
  buildAddUserMessageParams,
  buildThreadStartParams,
  getSharedOrbitClient,
} from "../lib/orbit-client.mjs";
import { resolveEffort } from "../lib/orbit-native-server.mjs";
import { executeOrbitNativeResponse } from "../lib/orbit-native-sidecar.mjs";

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

test("native body and header efforts default to the model's supported levels", () => {
  for (const effort of ["ultra", "persistent"]) {
    for (const model of ["gpt-6.3-astra", "codex-aeon/gpt-6.3-astra", "codex/gpt-6.3-astra"]) {
      assert.equal(resolveEffort({ model, reasoning: { effort } }, "low"), effort);
      assert.equal(resolveEffort({ model }, effort), effort);
    }
    const model = "gpt-6.2-sol";
    assert.equal(resolveEffort({ model, reasoning: { effort } }), "max");
    assert.equal(resolveEffort({ model }, effort), "max");
  }
});

test("native logs and outgoing requests agree on extended effort and downgrades", async t => {
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const logs = [];
  const request = (body, effort) => executeOrbitNativeResponse({
    body,
    root: process.cwd(),
    orbitOptions: { effort },
    connect: async () => ({ targetPort: 14332, ticket: "local-test" }),
    log: line => logs.push(line),
  });

  await request({ model: "gpt-6.3-astra", reasoning: { effort: "ultra" } });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /effort=ultra tier=default/);
  assert.doesNotMatch(logs[0], /effort_requested|档位降级/);
  assert.equal(JSON.parse(send.mock.calls[0].arguments[1].body).reasoning.effort, "ultra");

  logs.length = 0;
  const body = { model: "gpt-6.2-sol", reasoning: { effort: "ultra", summary: "auto" } };
  await request(body, "low");
  assert.equal(logs.length, 2);
  assert.match(logs[0], /effort=max .* effort_requested=ultra$/);
  assert.equal(logs[1], "[orbit-native] 档位降级：请求 ultra，实际 max（模型 gpt-6.2-sol 不支持 ultra）");
  const outgoing = send.mock.calls[1].arguments[1];
  assert.deepEqual(JSON.parse(outgoing.body).reasoning, { effort: "max", summary: "auto" });
  assert.equal(outgoing.headers["x-orbit-effort"], "max");
  assert.equal(body.reasoning.effort, "ultra");

  logs.length = 0;
  await request({ model: "gpt-6.2-sol" }, "persistent");
  assert.equal(logs.length, 2);
  assert.match(logs[0], /effort=max .* effort_requested=persistent$/);
  assert.match(logs[1], /请求 persistent，实际 max/);
  assert.equal(send.mock.calls[2].arguments[1].headers["x-orbit-effort"], "max");
});
