#!/usr/bin/env node
// Post file and folder names to the HTTP daemon's /convert-path and require
// each MP3 under its literal name: a name is data, no shell may ever read it.
//
//   node scripts/http-server-names.mjs
//
// Runs src/bin/http_server.mjs itself from a scratch folder, on its usual port
// (8765, which must be free). The conversion core and `chown` are stand-ins, so
// this needs neither the decoder, nor ffmpeg, nor root.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const work = mkdtempSync(join(tmpdir(), "http-server-names-"));
for (const d of ["bin", "lib", "path", "cwd"]) mkdirSync(join(work, d));
copyFileSync(fileURLToPath(new URL("../src/bin/http_server.mjs", import.meta.url)), join(work, "bin", "http_server.mjs"));
writeFileSync(join(work, "lib", "core.mjs"), `
import { writeFile } from "node:fs/promises";
export const inspectFile = async () => ({ format: "ds2_qp", encryption: "none" });
export async function convertFile(input, output) {
  await writeFile(output, "mp3");
  return { format: "ds2_qp", sampleRate: 16000, duration_s: 1, mp3_bytes: 3 };
}
`);
// Records its arguments, one per line.
const chownLog = join(work, "chown.log");
writeFileSync(join(work, "path", "chown"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "$CHOWN_LOG"\n`, { mode: 0o755 });
const input = join(work, "in.ds2");
writeFileSync(input, "ds2");

// A command hidden in a name would leave its marker file here.
const cwd = join(work, "cwd");
const daemon = spawn(process.execPath, [join(work, "bin", "http_server.mjs")], {
  cwd,
  env: { ...process.env, PATH: `${join(work, "path")}:${process.env.PATH}`, CHOWN_LOG: chownLog },
  stdio: ["ignore", "pipe", "inherit"],
});

async function convert(dir, name) {
  const res = await fetch("http://127.0.0.1:8765/convert-path", {
    method: "POST",
    body: JSON.stringify({ input, output_dirs: [dir], output_name: name }),
  });
  return { status: res.status, body: await res.json() };
}

let failed = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`ok    ${label}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${label}\n      ${e.message.replaceAll("\n", "\n      ")}`);
  }
}

let n = 0;
async function delivered(folder, name) {
  const parent = join(work, `out${++n}`);
  const dir = join(parent, folder);
  const dest = join(dir, name);
  rmSync(chownLog, { force: true });

  const { status, body } = await convert(dir, name);
  const ran = readdirSync(cwd);
  for (const f of ran) rmSync(join(cwd, f));

  assert.deepEqual(ran, [], "a command in the name was executed");
  assert.equal(status, 200);
  assert.deepEqual(body.distributed, [dest]);
  assert.deepEqual(readdirSync(parent), [folder]);
  assert.deepEqual(readdirSync(dir), [name]);
  assert.equal(readFileSync(dest, "utf8"), "mp3");
  assert.equal(statSync(dest).mode & 0o777, 0o666, "file mode");
  assert.equal(statSync(dir).mode & 0o777, 0o777, "folder mode");
  const args = existsSync(chownLog) ? readFileSync(chownLog, "utf8").trimEnd().split("\n") : [];
  assert.ok(args.includes("www-data:www-data") && args.at(-1) === dest, `chown was given ${JSON.stringify(args)}`);
}

try {
  await new Promise((ready, reject) => {
    daemon.stdout.on("data", (d) => { if (String(d).includes("listening on")) ready(); });
    daemon.on("exit", (code) => reject(new Error(`the daemon stopped (exit code ${code}); is port 8765 free?`)));
  });

  for (const name of [
    "dictation.mp3",
    "with spaces.mp3",
    "réunion d'été (2).mp3",
    "-dash.mp3",
    "back\\slash.mp3",
    "$HOME.mp3",
    "$(touch ran).mp3",
    "`touch ran`.mp3",
    '"; touch ran; ".mp3',
  ]) {
    await check(`file    ${name}`, () => delivered("1234567", name));
    await check(`folder  ${name}`, () => delivered(name, "dictation.mp3"));
  }

  for (const name of ["../up.mp3", "sub/down.mp3", "/up.mp3", "..", ".", ["list.mp3"]]) {
    await check(`refused ${JSON.stringify(name)}`, async () => {
      const dir = join(work, `out${++n}`, "1234567");
      const { status, body } = await convert(dir, name);
      assert.equal(status, 400);
      assert.equal(body.ok, false);
      assert.ok(!existsSync(join(dir, "..")), "something was written");
    });
  }
} finally {
  daemon.removeAllListeners("exit");
  daemon.kill();
  rmSync(work, { recursive: true, force: true });
}

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
