#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { readLocalCodexAuth } from "../lib/auth.mjs";
import { DEFAULT_ORBIT_EFFORT, DEFAULT_ORBIT_MODEL, OrbitClient } from "../lib/orbit-client.mjs";

const usage = 'Usage: node tools/orbit-ask.mjs [--model MODEL] [--effort EFFORT] [--image FILE ...] (--prompt-file FILE | --prompt "text")';
const mimeTypes = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

function readImage(path) {
  const st = statSync(path);
  if (!st.isFile()) {
    throw new Error(`not a regular file: ${path}`);
  }
  if (st.blocks === 0) {
    throw new Error(`OneDrive placeholder (cloud-only) file, not downloaded locally: ${path}`);
  }
  const mime = mimeTypes.get(extname(path).toLowerCase());
  if (!mime) {
    throw new Error(`unsupported image extension: ${path}`);
  }
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

function parseInput() {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: DEFAULT_ORBIT_MODEL },
      effort: { type: "string", default: DEFAULT_ORBIT_EFFORT },
      image: { type: "string", multiple: true, default: [] },
      "prompt-file": { type: "string" },
      prompt: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return null;
  if (values.image.length > 4) throw new Error("at most 4 images are allowed");
  if ((values.prompt === undefined) === (values["prompt-file"] === undefined)) {
    throw new Error("provide exactly one of --prompt-file or --prompt");
  }
  const prompt = values.prompt ?? readFileSync(values["prompt-file"], "utf8");
  if (!prompt.trim()) throw new Error("empty prompt");
  return { model: values.model, effort: values.effort, prompt, images: values.image.map(readImage) };
}

function writeLine(stream, line) {
  return new Promise((resolve, reject) => {
    stream.write(`${line}\n`, error => error ? reject(error) : resolve());
  });
}

let errorCode = 2;
let accessToken;
try {
  const input = parseInput();
  errorCode = 1;
  if (!input) {
    await writeLine(process.stdout, usage);
  } else {
    const { model, effort, prompt, images } = input;
    const auth = await readLocalCodexAuth();
    if (!auth?.accessToken) throw new Error("no local Codex login");
    accessToken = auth.accessToken;
    const start = performance.now();
    const client = new OrbitClient({ accessToken, accountId: auth.accountId }, { effort });
    try {
      const { text } = await client.chat({ model, prompt, images }); // chat() resolves to { text }
      const elapsed = ((performance.now() - start) / 1000).toFixed(1);
      await writeLine(process.stdout, text);
      await writeLine(process.stderr, `orbit-ask: model=${model} effort=${effort} images=${images.length} calls=1 elapsed=${elapsed}s`);
    } finally {
      await client.close();
    }
  }
} catch (error) {
  process.exitCode = errorCode;
  const message = String(error?.message ?? error);
  await writeLine(process.stderr, `orbit-ask: error: ${accessToken ? message.replaceAll(accessToken, "[redacted]") : message}`);
}
process.exit(process.exitCode ?? 0);
