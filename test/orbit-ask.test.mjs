import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAddUserMessageParams } from "../lib/orbit-client.mjs";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "orbit-ask-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function checkError(args, pattern) {
    const result = spawnSync(process.execPath, ["tools/orbit-ask.mjs", ...args], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex") },
      encoding: "utf8",
      timeout: 10000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, pattern);
  }
  return { home, checkError };
}

test("rejects more than four images before reading them", t => {
  const { checkError } = fixture(t);
  const images = Array.from({ length: 5 }, (_, i) => ["--image", `${i}.jpg`]).flat();
  checkError(["--prompt", "q", ...images], /at most 4/i);
});

test("requires a prompt", t => {
  fixture(t).checkError([], /--prompt/);
});

test("reports a missing image after reading an existing image", t => {
  const { home, checkError } = fixture(t);
  const path = join(home, "local.jpg");
  writeFileSync(path, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  checkError(["--prompt", "q", "--image", path, "--image", join(home, "missing.jpg")], /not found|ENOENT/i);
});

test("rejects an unsupported image extension", t => {
  const { home, checkError } = fixture(t);
  const path = join(home, "image.txt");
  writeFileSync(path, "sample");
  checkError(["--prompt", "q", "--image", path], /unsupported image extension/i);
});

test("appends the image URL after the prompt in the message input", () => {
  const url = "data:image/png;base64,AA==";
  const { input } = buildAddUserMessageParams({ threadId: "t", model: "m", text: "q", images: [url] });
  assert.deepEqual(input, [{ type: "text", text: "q" }, { type: "image", url }]);
});
