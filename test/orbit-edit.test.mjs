import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VirtualWorkspace, globToRegExp, parseModelActions, renderDiff,
  resolveInsideRoot, runActions,
} from "../lib/edit-harness.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-edit-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(root, "README.md"), "hello\n");
  return root;
}

test("resolveInsideRoot rejects relative and absolute escapes", () => {
  const root = fixture();
  assert.throws(() => resolveInsideRoot(root, "../outside.txt"), /escapes root/);
  assert.throws(() => resolveInsideRoot(root, "/etc/passwd"), /absolute paths/);
  assert.equal(resolveInsideRoot(root, "src/a.mjs"), join(realpathSync(root), "src/a.mjs"));
});

test("resolveInsideRoot rejects symlinks that leave the root", () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "orbit-edit-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  symlinkSync(outside, join(root, "link"));
  assert.throws(() => resolveInsideRoot(root, "link/secret.txt"), /symlink/);
});

test("patch replaces a unique match and rejects ambiguous matches", () => {
  const root = fixture();
  const workspace = new VirtualWorkspace(root);
  workspace.patch("src/a.mjs", [{ find: "const b = 2;", replace: "const b = 3;" }]);
  assert.match(workspace.readText("src/a.mjs").text, /const b = 3;/);
  assert.throws(
    () => workspace.patch("src/a.mjs", [{ find: "const", replace: "let" }]),
    /matches 2 times/,
  );
});

test("write, delete and commit create backups and update disk", () => {
  const root = fixture();
  const workspace = new VirtualWorkspace(root);
  workspace.patch("src/a.mjs", [{ find: "const a = 1;", replace: "const a = 10;" }]);
  workspace.write("src/new.txt", "new file\n");
  workspace.delete("README.md");
  assert.equal(workspace.changes().length, 3);
  const { backupDir } = workspace.commit();
  assert.equal(readFileSync(join(root, "src", "a.mjs"), "utf8"), "const a = 10;\nconst b = 2;\n");
  assert.equal(readFileSync(join(root, "src", "new.txt"), "utf8"), "new file\n");
  assert.equal(existsSync(join(root, "README.md")), false);
  assert.equal(readFileSync(join(backupDir, "src", "a.mjs"), "utf8"), "const a = 1;\nconst b = 2;\n");
  assert.equal(readFileSync(join(backupDir, "README.md"), "utf8"), "hello\n");
  assert.equal(workspace.changes().length, 0);
});

test("diff shows removed and added lines", () => {
  const diff = renderDiff("src/a.mjs", "one\ntwo\nthree\n", "one\nTWO\nthree\n");
  assert.match(diff, /^--- a\/src\/a\.mjs/m);
  assert.match(diff, /^-two$/m);
  assert.match(diff, /^\+TWO$/m);
});

test("parseModelActions accepts a fenced JSON object and an action array", () => {
  assert.deepEqual(
    parseModelActions('```json\n{"action":"done","summary":"ok"}\n```'),
    [{ action: "done", summary: "ok" }],
  );
  assert.equal(
    parseModelActions('{"actions":[{"action":"list"},{"action":"read","paths":["a"]}]}').length,
    2,
  );
  assert.throws(() => parseModelActions("not json"), /no JSON object/);
  assert.throws(() => parseModelActions('{"action":"rm"}'), /unknown action/);
});

test("runActions executes read, search, patch and done", () => {
  const root = fixture();
  const workspace = new VirtualWorkspace(root);
  const result = runActions(workspace, [
    { action: "read", paths: ["src/a.mjs"] },
    { action: "search", pattern: "const b" },
    { action: "patch", edits: [{ path: "src/a.mjs", find: "const b = 2;", replace: "const b = 4;" }] },
    { action: "done", summary: "changed b" },
  ]);
  assert.equal(result.done, true);
  assert.equal(result.summary, "changed b");
  assert.match(result.text, /--- src\/a\.mjs ---/);
  assert.match(result.text, /src\/a\.mjs:2: const b = 2;/);
  assert.match(result.text, /\[patch\] src\/a\.mjs \(1 edit\)/);
  assert.match(workspace.readText("src/a.mjs").text, /const b = 4;/);
});

test("runActions reports a failed edit and lets the model retry", () => {
  const root = fixture();
  const workspace = new VirtualWorkspace(root);
  const result = runActions(workspace, [
    { action: "patch", edits: [{ path: "src/a.mjs", find: "missing", replace: "x" }] },
  ]);
  assert.equal(result.done, false);
  assert.match(result.text, /\[error patch\].*not found/);
  assert.equal(workspace.changes().length, 0);
});

test("glob helper and ignored directories", () => {
  assert.equal(globToRegExp("**/*.mjs").test("src/a.mjs"), true);
  assert.equal(globToRegExp("*.md").test("README.md"), true);
  const root = fixture();
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "x.mjs"), "const b = 2;\n");
  const workspace = new VirtualWorkspace(root);
  const results = workspace.search("const b");
  assert.equal(results.length, 1);
  assert.match(results[0], /^src\/a\.mjs:/);
});
