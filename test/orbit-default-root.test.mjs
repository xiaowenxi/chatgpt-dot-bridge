import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { defaultOrbitWorkspaceRoot, resolveOrbitToolsRoot } from "../lib/orbit-tools-bridge.mjs"

function withTempDefaultRoot(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-default-root-"))
  const target = path.join(base, "orbit-workspace")
  const prev = process.env.CHATGPT_DOT_ORBIT_DEFAULT_ROOT
  process.env.CHATGPT_DOT_ORBIT_DEFAULT_ROOT = target
  t.after(() => {
    if (prev === undefined) delete process.env.CHATGPT_DOT_ORBIT_DEFAULT_ROOT
    else process.env.CHATGPT_DOT_ORBIT_DEFAULT_ROOT = prev
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { base, target }
}

test("defaultOrbitWorkspaceRoot creates directory with mode 0o700 and returns realpath", (t) => {
  const { target } = withTempDefaultRoot(t)
  const root = defaultOrbitWorkspaceRoot()
  assert.equal(fs.existsSync(target), true)
  assert.equal(root, fs.realpathSync(target))
  const stat = fs.statSync(root)
  assert.equal(stat.isDirectory(), true)
  assert.equal(stat.mode & 0o777, 0o700)
})

test("resolveOrbitToolsRoot falls back to defaultOrbitWorkspaceRoot when request has no cwd", (t) => {
  withTempDefaultRoot(t)
  const defaultRoot = defaultOrbitWorkspaceRoot()
  assert.equal(resolveOrbitToolsRoot({ input: "hi" }, defaultRoot), defaultRoot)
})

test("resolveOrbitToolsRoot prefers request <cwd> over defaultOrbitWorkspaceRoot", (t) => {
  const { base } = withTempDefaultRoot(t)
  const defaultRoot = defaultOrbitWorkspaceRoot()
  const requestDir = path.join(base, "request-workspace")
  fs.mkdirSync(requestDir)
  const resolved = resolveOrbitToolsRoot({ input: `<cwd>${requestDir}</cwd>\nhi` }, defaultRoot)
  assert.equal(resolved, fs.realpathSync(requestDir))
})

test("resolveOrbitToolsRoot still throws httpStatus 400 when no cwd and configuredRoot is undefined", () => {
  assert.throws(
    () => resolveOrbitToolsRoot({ input: "hi" }, undefined),
    (err) => err?.httpStatus === 400,
  )
})
