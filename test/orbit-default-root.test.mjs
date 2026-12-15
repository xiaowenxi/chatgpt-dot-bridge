import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { defaultOrbitWorkspaceRoot, labelledWorkingDirectory, resolveOrbitToolsRoot } from "../lib/orbit-tools-bridge.mjs"

test("labelled working directories accept Windows drives and still require an absolute path", t => {
  assert.equal(labelledWorkingDirectory('cwd: "D:\\项目 甲\\src"\r\n'), "D:\\项目 甲\\src")
  assert.equal(labelledWorkingDirectory("working_directory=c:/work\r\nnext"), "c:/work")
  assert.equal(labelledWorkingDirectory("cwd: \\\\wsl.localhost\\Ubuntu\\src"), "\\\\wsl.localhost\\Ubuntu\\src")
  assert.equal(labelledWorkingDirectory("workdir: D:relative"), undefined)
  const { base } = withTempDefaultRoot(t)
  assert.equal(resolveOrbitToolsRoot({ input: "cwd: " + base }), fs.realpathSync(base))
  assert.throws(() => resolveOrbitToolsRoot({ input: "cwd: " + path.parse(base).root }), { httpStatus: 400 })
  assert.throws(() => resolveOrbitToolsRoot({ input: "cwd: " + os.homedir() }), { httpStatus: 400 })
})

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
  if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o700)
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
