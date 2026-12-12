import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_IGNORED = new Set([
  ".git", "node_modules", ".orbit-edit-backup", ".orbit-work",
  "dist", "build", ".next", "coverage", ".cache",
]);

export const DEFAULT_MAX_READ_BYTES = 256 * 1024;
export const DEFAULT_MAX_RESULT_CHARS = 120 * 1024;

export function toPosix(value) {
  return value.split(sep).join("/");
}

export function clip(text, limit) {
  if (typeof text !== "string" || text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… (truncated, ${text.length - limit} chars omitted)`;
}

export function resolveInsideRoot(root, candidate = ".") {
  const rootReal = realpathSync(root);
  if (typeof candidate !== "string") throw new Error("path must be a string");
  const trimmed = candidate.trim() || ".";
  if (isAbsolute(trimmed)) throw new Error(`absolute paths are not allowed: ${candidate}`);
  const abs = resolve(rootReal, trimmed);
  const rel = relative(rootReal, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path escapes root: ${candidate}`);
  }
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    const realRel = relative(rootReal, realProbe);
    if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
      throw new Error(`path escapes root via symlink: ${candidate}`);
    }
  }
  return abs;
}

export function isIgnoredRelative(rel) {
  return rel.split("/").some(part => DEFAULT_IGNORED.has(part));
}

export function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${pattern}$`);
}

export function renderDiff(rel, before, after, { context = 3, maxLines = 400 } = {}) {
  if (before === after) return "";
  const a = before == null ? [] : before.split("\n");
  const b = after == null ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const from = Math.max(0, start - context);
  const toA = Math.min(a.length, endA + context);
  const toB = Math.min(b.length, endB + context);
  const lines = [
    `--- ${before == null ? "/dev/null" : `a/${rel}`}`,
    `+++ ${after == null ? "/dev/null" : `b/${rel}`}`,
    `@@ -${from + 1},${toA - from} +${from + 1},${toB - from} @@`,
  ];
  for (let i = from; i < start; i++) lines.push(` ${a[i]}`);
  let removed = a.slice(start, endA);
  let added = b.slice(start, endB);
  let truncated = false;
  if (removed.length + added.length > maxLines) {
    removed = removed.slice(0, Math.floor(maxLines / 2));
    added = added.slice(0, Math.floor(maxLines / 2));
    truncated = true;
  }
  for (const line of removed) lines.push(`-${line}`);
  for (const line of added) lines.push(`+${line}`);
  for (let i = endA; i < toA; i++) lines.push(` ${a[i]}`);
  if (truncated) lines.push("… (diff truncated)");
  return lines.join("\n");
}

export function parseModelActions(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("empty model reply");
  const cleaned = text.trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("model reply contains no JSON object");
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  }
  const actions = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.actions)
      ? parsed.actions
      : parsed?.action
        ? [parsed]
        : null;
  if (!actions?.length) throw new Error("model reply contains no actions");
  const allowed = new Set(["list", "read", "search", "patch", "write", "delete", "done"]);
  for (const action of actions) {
    if (!action || typeof action !== "object" || typeof action.action !== "string") {
      throw new Error("each action needs a string field named action");
    }
    if (!allowed.has(action.action)) throw new Error(`unknown action: ${action.action}`);
    if (action.action === "patch" && !Array.isArray(action.edits)) {
      throw new Error("patch requires an edits array");
    }
  }
  return actions;
}

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

export class VirtualWorkspace {
  constructor(root, {
    maxReadBytes = DEFAULT_MAX_READ_BYTES,
    maxResultChars = DEFAULT_MAX_RESULT_CHARS,
  } = {}) {
    this.root = realpathSync(root);
    this.maxReadBytes = maxReadBytes;
    this.maxResultChars = maxResultChars;
    this.overlay = new Map();
    this.before = new Map();
    this.filesScanned = 0;
  }

  abs(rel) {
    const abs = resolveInsideRoot(this.root, rel);
    const relativePath = toPosix(relative(this.root, abs));
    if (relativePath && isIgnoredRelative(relativePath)) {
      throw new Error(`ignored path: ${rel}`);
    }
    return abs;
  }

  rel(abs) {
    return toPosix(relative(this.root, abs)) || ".";
  }

  snapshot(abs) {
    if (this.before.has(abs)) return;
    let value = null;
    try {
      if (statSync(abs).isFile()) value = readFileSync(abs, "utf8");
    } catch {
      value = null;
    }
    this.before.set(abs, value);
  }

  read(abs) {
    if (this.overlay.has(abs)) {
      const value = this.overlay.get(abs);
      if (value == null) throw new Error(`file was deleted in this session: ${this.rel(abs)}`);
      return value;
    }
    const stat = statSync(abs);
    if (!stat.isFile()) throw new Error(`not a regular file: ${this.rel(abs)}`);
    return readFileSync(abs, "utf8");
  }

  readText(rel) {
    const abs = this.abs(rel);
    const text = this.read(abs);
    return { rel: this.rel(abs), text: clip(text, this.maxReadBytes) };
  }

  write(rel, content) {
    if (typeof content !== "string") throw new Error("content must be a string");
    const abs = this.abs(rel);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      throw new Error(`cannot write to a directory: ${rel}`);
    }
    this.snapshot(abs);
    this.overlay.set(abs, content);
    return this.rel(abs);
  }

  delete(rel) {
    const abs = this.abs(rel);
    if (!existsSync(abs) && !this.overlay.has(abs)) throw new Error(`file does not exist: ${rel}`);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      throw new Error(`delete only removes files, not directories: ${rel}`);
    }
    this.snapshot(abs);
    this.overlay.set(abs, null);
    return this.rel(abs);
  }

  patch(rel, edits) {
    if (!Array.isArray(edits) || edits.length === 0) throw new Error("edits must be a non-empty array");
    const abs = this.abs(rel);
    let content = this.read(abs);
    for (const [index, edit] of edits.entries()) {
      const find = edit?.find;
      const replace = edit?.replace;
      if (typeof find !== "string" || find === "") throw new Error(`edit ${index + 1}: find must be a non-empty string`);
      if (typeof replace !== "string") throw new Error(`edit ${index + 1}: replace must be a string`);
      const occurrences = content.split(find).length - 1;
      if (occurrences === 0) throw new Error(`edit ${index + 1}: find text not found in ${rel}`);
      if (occurrences > 1 && edit.all !== true) {
        throw new Error(`edit ${index + 1}: find text matches ${occurrences} times in ${rel}; make it unique or set all=true`);
      }
      content = edit.all === true ? content.split(find).join(replace) : content.replace(find, replace);
    }
    this.snapshot(abs);
    this.overlay.set(abs, content);
    return { rel: this.rel(abs), edits: edits.length };
  }

  changes() {
    const list = [];
    for (const [abs, after] of this.overlay) {
      const before = this.before.get(abs) ?? null;
      if (before === after) continue;
      list.push({ abs, rel: this.rel(abs), before, after });
    }
    return list.sort((left, right) => left.rel.localeCompare(right.rel));
  }

  commit() {
    const changes = this.changes();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = join(this.root, ".orbit-edit-backup", stamp);
    for (const change of changes) {
      if (change.before == null) continue;
      const backupPath = join(backupDir, change.rel);
      mkdirSync(dirname(backupPath), { recursive: true });
      writeFileSync(backupPath, change.before);
    }
    for (const change of changes) {
      if (change.after == null) {
        try {
          unlinkSync(change.abs);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        continue;
      }
      mkdirSync(dirname(change.abs), { recursive: true });
      const temp = `${change.abs}.orbit-edit-tmp-${process.pid}`;
      writeFileSync(temp, change.after);
      renameSync(temp, change.abs);
    }
    this.overlay.clear();
    this.before.clear();
    return { backupDir, changes };
  }

  diff() {
    return this.changes().map(change => renderDiff(change.rel, change.before, change.after)).join("\n");
  }

  tree(rel = ".", depth = 2) {
    const abs = this.abs(rel);
    const relBase = this.rel(abs);
    const lines = [`${relBase === "." ? "." : `${relBase}/`}`];
    const maxEntries = 400;
    const walkDir = (dirAbs, dirRel, level, prefix) => {
      if (level > depth || lines.length >= maxEntries) return;
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries = entries
        .filter(entry => !DEFAULT_IGNORED.has(entry.name))
        .sort((left, right) => left.name.localeCompare(right.name));
      for (let index = 0; index < entries.length; index++) {
        if (lines.length >= maxEntries) {
          lines.push("… (tree truncated)");
          return;
        }
        const entry = entries[index];
        const last = index === entries.length - 1;
        const childRel = dirRel === "." ? entry.name : `${dirRel}/${entry.name}`;
        const branch = `${prefix}${last ? "└─ " : "├─ "}`;
        const childAbs = join(dirAbs, entry.name);
        if (entry.isSymbolicLink()) {
          lines.push(`${branch}${entry.name} -> symlink`);
        } else if (entry.isDirectory()) {
          lines.push(`${branch}${entry.name}/`);
          walkDir(childAbs, childRel, level + 1, `${prefix}${last ? "   " : "│  "}`);
        } else if (entry.isFile()) {
          let size = "";
          try {
            size = ` (${statSync(childAbs).size}B)`;
          } catch {
            size = "";
          }
          lines.push(`${branch}${entry.name}${size}`);
        }
      }
    };
    walkDir(abs, relBase, 1, "");
    return lines.join("\n");
  }

  search(pattern, { glob, caseSensitive = false, maxResults = 100 } = {}) {
    if (typeof pattern !== "string" || !pattern) throw new Error("search pattern must be a non-empty string");
    let regex;
    try {
      regex = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (error) {
      throw new Error(`invalid regular expression: ${error.message}`);
    }
    const globRegex = glob ? globToRegExp(glob) : null;
    const results = [];
    const visit = (dirAbs, dirRel, level) => {
      if (level > 12 || results.length >= maxResults) return;
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (results.length >= maxResults) return;
        if (DEFAULT_IGNORED.has(entry.name)) continue;
        const childRel = dirRel === "." ? entry.name : `${dirRel}/${entry.name}`;
        const childAbs = join(dirAbs, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          visit(childAbs, childRel, level + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (globRegex && !globRegex.test(childRel)) continue;
        let stat;
        try {
          stat = statSync(childAbs);
        } catch {
          continue;
        }
        if (stat.size > 1024 * 1024) continue;
        this.filesScanned++;
        let content;
        try {
          content = readFileSync(childAbs, "utf8");
        } catch {
          continue;
        }
        if (content.includes("\u0000")) continue;
        const lines = content.split("\n");
        for (let index = 0; index < lines.length && results.length < maxResults; index++) {
          if (!regex.test(lines[index])) continue;
          results.push(`${childRel}:${index + 1}: ${clip(lines[index].trim(), 200)}`);
        }
      }
    };
    visit(this.root, ".", 1);
    return results;
  }
}

export function runActions(workspace, actions, { maxResultChars = DEFAULT_MAX_RESULT_CHARS } = {}) {
  const parts = [];
  let done = false;
  let summary = "";
  const push = value => {
    if (parts.length < 200) parts.push(value);
  };
  for (const action of actions) {
    const name = action?.action;
    try {
      if (name === "done") {
        done = true;
        summary = clip(String(action.summary ?? ""), 4000);
        push(`[done] ${summary || "(no summary)"}`);
        break;
      }
      if (name === "list") {
        const depth = Math.min(4, Math.max(1, Number(action.depth) || 2));
        push(`[list ${action.path ?? "."}]\n${workspace.tree(action.path ?? ".", depth)}`);
        continue;
      }
      if (name === "read") {
        const paths = asArray(action.paths ?? action.path);
        if (paths.length === 0) throw new Error("read requires paths");
        if (paths.length > 10) throw new Error("read accepts at most 10 paths");
        const chunks = [];
        for (const rel of paths) {
          const { rel: shown, text } = workspace.readText(rel);
          chunks.push(`--- ${shown} ---\n${text}`);
        }
        push(`[read]\n${chunks.join("\n\n")}`);
        continue;
      }
      if (name === "search") {
        const results = workspace.search(action.pattern, {
          glob: action.glob,
          caseSensitive: action.caseSensitive === true,
          maxResults: Math.min(200, Math.max(1, Number(action.maxResults) || 100)),
        });
        push(`[search ${action.pattern}]\n${results.length ? results.join("\n") : "(no matches)"}`);
        continue;
      }
      if (name === "patch") {
        const touched = new Map();
        for (const [index, edit] of action.edits.entries()) {
          if (!edit || typeof edit !== "object") throw new Error(`edit ${index + 1} is not an object`);
          const rel = edit.path ?? action.path;
          if (typeof rel !== "string" || !rel) throw new Error(`edit ${index + 1} needs a path`);
          const result = workspace.patch(rel, [edit]);
          touched.set(result.rel, (touched.get(result.rel) ?? 0) + 1);
        }
        push(`[patch] ${[...touched].map(([rel, count]) => `${rel} (${count} edit${count === 1 ? "" : "s"})`).join(", ")}`);
        continue;
      }
      if (name === "write") {
        if (typeof action.path !== "string" || !action.path) throw new Error("write requires a path");
        const rel = workspace.write(action.path, action.content ?? "");
        push(`[write] ${rel}`);
        continue;
      }
      if (name === "delete") {
        if (typeof action.path !== "string" || !action.path) throw new Error("delete requires a path");
        const rel = workspace.delete(action.path);
        push(`[delete] ${rel}`);
        continue;
      }
      throw new Error(`unknown action: ${name}`);
    } catch (error) {
      push(`[error ${name}] ${error.message}`);
    }
  }
  let text = parts.join("\n\n");
  if (text.length > maxResultChars) text = `${text.slice(0, maxResultChars)}\n… (result truncated)`;
  return { text, done, summary };
}
