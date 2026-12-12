import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolHost, buildDeveloperInstructions } from "../lib/tool-host.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-tool-host-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(root, "note.txt"), "alpha\n");
  return root;
}

test("read_file, list_dir and search see the workspace", async () => {
  const host = new ToolHost(fixture());
  const read = await host.execute("read_file", { path: "src/a.mjs" });
  assert.equal(read.success, true);
  assert.match(read.contentItems[0].text, /const b = 2;/);
  const list = await host.execute("list_dir", { path: "." });
  assert.match(list.contentItems[0].text, /src\//);
  const search = await host.execute("search", { pattern: "const b" });
  assert.match(search.contentItems[0].text, /src\/a\.mjs:2:/);
});

test("replace_in_file writes the file and creates a backup", async () => {
  const root = fixture();
  const host = new ToolHost(root);
  const result = await host.execute("replace_in_file", {
    path: "note.txt", find: "alpha", replace: "omega\ndone",
  });
  assert.equal(result.success, true);
  assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "omega\ndone\n");
  const backups = join(root, ".orbit-edit-backup");
  assert.equal(existsSync(backups), true);
  const entries = readFileSync(join(root, "note.txt"), "utf8");
  assert.match(entries, /omega/);
});

test("write_file creates a new file", async () => {
  const root = fixture();
  const host = new ToolHost(root);
  const result = await host.execute("write_file", { path: "src/new.txt", content: "hello\n" });
  assert.equal(result.success, true);
  assert.equal(readFileSync(join(root, "src", "new.txt"), "utf8"), "hello\n");
});

test("write_file refuses to overwrite a large existing file", async () => {
  const root = fixture();
  const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");
  writeFileSync(join(root, "big.py"), lines);
  const host = new ToolHost(root, { maxRewriteLines: 300 });
  const rejected = await host.execute("write_file", { path: "big.py", content: "replaced\n" });
  assert.equal(rejected.success, false);
  assert.match(rejected.errorMessage, /400 lines.*replace_in_file/);
  const created = await host.execute("write_file", { path: "new.py", content: "new\n" });
  assert.equal(created.success, true);
});

test("path escapes and ambiguous replace return errors instead of writing", async () => {
  const root = fixture();
  const host = new ToolHost(root);
  const escaped = await host.execute("read_file", { path: "../outside.txt" });
  assert.equal(escaped.success, false);
  assert.match(escaped.errorMessage, /escapes root/);
  const ambiguous = await host.execute("replace_in_file", {
    path: "src/a.mjs", find: "const", replace: "let",
  });
  assert.equal(ambiguous.success, false);
  assert.match(ambiguous.errorMessage, /matches 2 times/);
});

test("run_command runs inside the workspace and can be disabled", async () => {
  const root = fixture();
  const host = new ToolHost(root);
  const result = await host.execute("run_command", { command: "printf hi" });
  assert.equal(result.success, true);
  assert.match(result.contentItems[0].text, /exit=0/);
  assert.match(result.contentItems[0].text, /hi/);

  const noCommand = new ToolHost(root, { allowCommand: false });
  assert.equal(noCommand.specs.some(spec => spec.name === "run_command"), false);
  const blocked = await noCommand.execute("run_command", { command: "printf no" });
  assert.equal(blocked.success, false);
  assert.match(blocked.errorMessage, /disabled/);
});

test("developer instructions mention the root and optional command tool", () => {
  const withCommand = buildDeveloperInstructions("/tmp/example", {
    allowCommand: true, maxRewriteLines: 300,
  });
  assert.match(withCommand, /\/tmp\/example/);
  assert.match(withCommand, /run_command/);
  assert.match(withCommand, /300/);
  const withoutCommand = buildDeveloperInstructions("/tmp/example", { allowCommand: false });
  assert.doesNotMatch(withoutCommand, /run_command/);
});
