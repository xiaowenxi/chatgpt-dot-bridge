import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Only the issued call is authenticated. The result remains client-supplied
// data. A new host cannot use this identifier to answer the original RPC.
const idPattern = /^call_dot1_([a-f0-9]{20})_(\d+)_(\d+)_([A-Za-z0-9_-]{22})$/;

function signature({ cred, model, clientThread, root, suggestionPrompt }, prefix, item) {
  const payload = [
    prefix, cred.accountId ?? "", cred.userId ?? "", model, clientThread, root,
    item.type, item.namespace ?? "", item.name, item.type === "custom_tool_call" ? item.input : item.arguments,
  ];
  // Ordinary receipts must never authorize an automatic background recovery.
  if (suggestionPrompt) payload.push("ambient_suggestions", suggestionPrompt);
  return createHmac("sha256", cred.accessToken)
    .update(JSON.stringify(payload)).digest().subarray(0, 16).toString("base64url");
}

export function issueBatch(scope, items) {
  const nonce = randomBytes(10).toString("hex");
  const ids = items.map((item, index) => {
    const prefix = `call_dot1_${nonce}_${index}_${items.length}_`;
    return prefix + signature(scope, prefix, item);
  });
  return { responseId: "resp_orbit_tool_" + nonce, ids };
}

export function isCall(item) {
  return item?.type === "function_call" || item?.type === "custom_tool_call";
}

function isOutput(item) {
  return item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
}

// Magpie exposes Codex's free-form exec as a function taking {input: source}.
// The desktop can send the original free-form item back in its history.
function execSource(item) {
  if (item.name !== "exec" || item.namespace) return null;
  if (item.type === "custom_tool_call") return typeof item.input === "string" ? item.input : null;
  try {
    const args = JSON.parse(item.arguments);
    if (typeof args?.input === "string" && Object.keys(args).length === 1) return args.input;
  } catch {}
  return null;
}

function matchesIssuedCall(scope, prefix, item, tag) {
  const matches = candidate => timingSafeEqual(Buffer.from(tag), Buffer.from(signature(scope, prefix, candidate)));
  if (matches(item)) return true;
  const source = execSource(item);
  return source !== null && matches({
    type: "function_call", name: "exec", arguments: JSON.stringify({ input: source }),
  });
}

// Match only the last batch and require a one-to-one call/result pairing.
// Account or token changes, partial copies and mixed threads fail closed.
export function verifiedBatch(scope, history, previous) {
  if (!scope.clientThread || !scope.cred?.accessToken) return null;
  const last = history.findLast(isCall);
  const match = idPattern.exec(last?.call_id);
  if (!match) return null;
  const [, nonce, , count] = match;
  const responseId = "resp_orbit_tool_" + nonce;
  if (previous && previous !== responseId) return null;
  const prefix = "call_dot1_" + nonce + "_";
  const lastResult = history.findLast(isOutput);
  if (typeof lastResult?.call_id !== "string" || !lastResult.call_id.startsWith(prefix)) return null;
  const batch = [];
  for (const item of history) {
    if (typeof item?.call_id === "string" && item.call_id.startsWith(prefix)) {
      batch.push(item);
    } else if (batch.length && (isCall(item) || isOutput(item))) {
      return null;
    }
  }
  if (batch.length !== 2 * Number(count)) return null;
  const calls = new Map();
  const results = new Map();
  const indexes = new Set();
  for (const item of batch) {
    const id = item.call_id;
    if (isCall(item)) {
      const parts = idPattern.exec(id);
      if (!parts || parts[3] !== count || Number(parts[2]) >= Number(count) || indexes.has(parts[2])) return null;
      const tag = parts[4];
      if (!matchesIssuedCall(scope, id.slice(0, -tag.length), item, tag)) return null;
      indexes.add(parts[2]);
      calls.set(id, item);
    } else {
      const call = calls.get(id);
      if (!call || item.type !== call.type + "_output" || results.has(id) || item.output == null) return null;
      results.set(id, item.output);
    }
  }
  if (results.size !== Number(count)) return null;
  return { responseId, calls, results };
}

// Preserve earlier results from this user turn only when their complete
// batches verify in the same scope. Key by the actual call object so a copied
// output elsewhere in history cannot replace the result that was checked.
export function recoveryRecords(scope, turn, latest) {
  const groups = new Map();
  for (const item of turn) {
    if (typeof item?.call_id !== "string" || latest.calls.has(item.call_id)) continue;
    const nonce = idPattern.exec(item.call_id)?.[1];
    if (!nonce) continue;
    if (!groups.has(nonce)) groups.set(nonce, []);
    groups.get(nonce).push(item);
  }
  const records = new Map();
  const add = batch => {
    if (!batch) return;
    for (const [id, call] of batch.calls) records.set(call, batch.results.get(id));
  };
  for (const items of groups.values()) add(verifiedBatch(scope, items));
  add(latest);
  return records;
}

// A different timeout or output limit must not launch a second copy of a command.
export function actionKey(item) {
  const source = execSource(item);
  if (source !== null) return JSON.stringify(["", "exec", source]);
  let args = item.type === "custom_tool_call" ? item.input : item.arguments;
  if (item.type === "function_call") {
    try {
      const parsed = JSON.parse(args);
      if (item.name === "exec_command" && typeof parsed?.cmd === "string") {
        args = [parsed.cmd.trim(), parsed.workdir ?? ""];
      } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b));
      }
    } catch {
      // Non-JSON inputs use their exact text.
    }
  }
  return JSON.stringify([item.namespace ?? "", item.name, args]);
}
