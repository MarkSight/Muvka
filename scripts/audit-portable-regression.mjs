/** 完整 Windows 包实际搬移/启动回归；docs/fixlog/2026-09-30-audit-auth-portable-relocation.md。 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { assertInside, assertPortableTreeHasNoLinks } from "./package-portable.mjs";

assert.equal(process.platform, "win32");
const root = resolve(".");
const release = join(root, "release");
const original = join(release, "MarkArtLand-Trial-Windows-x64");
const moved = join(release, `MarkArtLand-Trial-Windows-x64-audit-moved-${process.pid}`);
assertInside(release, original);
assertInside(release, moved);
assert.ok(existsSync(original), "build package:portable first");
assert.ok(!existsSync(moved), "move target must be fresh");
const dataRoot = mkdtempSync(join(root, ".tmp/portable-runtime-audit-"));
const env = {
  ...process.env,
  MARKARTLAND_DATA_DIR: dataRoot,
  MARKARTLAND_BOOTSTRAP_CONFIG: join(dataRoot, "isolated-bootstrap.json"),
  MARKARTLAND_NO_BROWSER: "1",
  MARKARTLAND_HOST: "127.0.0.1",
  MARKARTLAND_DEPLOYMENT: "local",
};
env.MARKARTLAND_NEXT_DIST_DIR = undefined;
const requireWeb = createRequire(join(root, "apps/web/package.json"));
const { chromium } = requireWeb("@playwright/test");
const results = [];

function killOwnProcess(child) {
  if (child.exitCode !== null) return;
  const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
}

async function start(pkg) {
  const child = spawn(join(pkg, "runtime/node.exe"), [join(pkg, "runtime/boot.cjs")], {
    cwd: pkg,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (bytes) => {
    output += bytes;
  });
  child.stderr.on("data", (bytes) => {
    output += bytes;
  });
  const deadline = Date.now() + 45000;
  while (
    !output.includes("MARKARTLAND_READY ") &&
    child.exitCode === null &&
    Date.now() < deadline
  ) {
    await new Promise((done) => setTimeout(done, 100));
  }
  const match = /MARKARTLAND_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
  if (!match) {
    killOwnProcess(child);
    throw new Error(`portable startup failed: ${output.slice(-1200)}`);
  }
  return { child, origin: match[1] };
}

async function check(pkg, label) {
  assertPortableTreeHasNoLinks(pkg);
  const probe = spawnSync(
    join(pkg, "runtime/node.exe"),
    [
      "--input-type=module",
      "-e",
      `
      import assert from 'node:assert/strict'; import {createRequire} from 'node:module'; import {pathToFileURL} from 'node:url';
      const requireWeb=createRequire(${JSON.stringify(join(pkg, "app/apps/web/package.json"))});
      const Database=requireWeb('better-sqlite3');const db=new Database(':memory:');
      assert.equal(db.prepare('select 7 as result').get().result,7);db.close();
      const shared=await import(pathToFileURL(requireWeb.resolve('@markartland/shared')).href);
      assert.equal(typeof shared.newId,'function');
      const sharp=requireWeb('sharp');assert.equal(sharp.versions.sharp,'0.35.4');
      console.log('SQLITE_WORKSPACE_SHARP_OK');`,
    ],
    { cwd: pkg, env, windowsHide: true, encoding: "utf8", timeout: 15000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.ok(probe.stdout.includes("SQLITE_WORKSPACE_SHARP_OK"));
  const runtime = await start(pkg);
  let browser;
  let second;
  try {
    const lock = JSON.parse(readFileSync(join(dataRoot, "runtime-host.json"), "utf8"));
    const health = await fetch(`${runtime.origin}/api/runtime/health`, {
      headers: { "x-markartland-runtime-token": lock.token },
    });
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.product, "markartland");
    assert.equal(body.version, "0.2.74");
    second = await start(pkg);
    assert.equal(second.origin, runtime.origin);
    assert.equal(
      JSON.parse(readFileSync(join(dataRoot, "runtime-host.json"), "utf8")).pid,
      lock.pid,
    );
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const page = await browser.newPage();
    const response = await page.goto(runtime.origin, { waitUntil: "networkidle" });
    assert.ok(response?.ok());
    assert.match(await page.title(), /MarkArtLand/i);
    results.push({
      label,
      native: "PASS",
      noLinks: "PASS",
      health: health.status,
      page: response.status(),
      reuse: "PASS",
    });
  } finally {
    await browser?.close();
    if (second) killOwnProcess(second.child);
    killOwnProcess(runtime.child);
  }
}

try {
  await check(original, "original");
  renameSync(original, moved);
  assert.ok(!existsSync(original));
  await check(moved, "moved-original-path-absent");
  console.log(JSON.stringify({ result: "PASS", results, dataRoot: "isolated" }, null, 2));
} finally {
  if (existsSync(moved) && !existsSync(original)) renameSync(moved, original);
}
