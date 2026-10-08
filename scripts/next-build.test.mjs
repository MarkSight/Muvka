import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildCommand = JSON.parse(readFileSync(join(repositoryRoot, "apps/web/package.json"), "utf8"))
  .scripts.build;

function buildFixture(t, { warm = false, fail = false, distDir = ".next" } = {}) {
  const webRoot = mkdtempSync(join(tmpdir(), "markartland-next-cache-"));
  t.after(() => rmSync(webRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const buildDir = join(webRoot, distDir);
  const nextDir = join(webRoot, "node_modules", "next");
  const binDir = join(webRoot, "node_modules", ".bin");
  mkdirSync(join(nextDir, "dist", "bin"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(webRoot, "package.json"), "{}\n");
  writeFileSync(join(nextDir, "package.json"), '{"name":"next"}\n');
  if (warm) {
    mkdirSync(join(buildDir, "cache", "webpack"), { recursive: true });
    writeFileSync(join(buildDir, "cache", "webpack", "sentinel"), "compiled-modules");
    writeFileSync(join(buildDir, "BUILD_ID"), "old-build");
    writeFileSync(join(buildDir, "markartland-build.json"), '{"version":1,"builtAt":"old"}');
  }
  // 框架边界用替身，真实执行 package build 与包装进程；不模拟包装器的缓存处理。
  const nextCli = join(nextDir, "dist", "bin", "next");
  writeFileSync(
    nextCli,
    `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = path.join(process.cwd(), process.env.MARKARTLAND_NEXT_DIST_DIR || ".next");
    assert.deepEqual(process.argv.slice(2), ["build"]);
    if (${warm}) assert.equal(fs.readFileSync(path.join(dir, "cache/webpack/sentinel"), "utf8"), "compiled-modules");
    assert.equal(fs.existsSync(path.join(dir, "BUILD_ID")), false);
    assert.equal(fs.existsSync(path.join(dir, "markartland-build.json")), false);
    if (${fail}) process.exit(7);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "BUILD_ID"), "new-build");
  `,
  );
  const shim = join(binDir, process.platform === "win32" ? "next.cmd" : "next");
  // 已分别考虑 Windows 的 cmd shim 与 macOS 的可执行 shell shim，仅供旧入口红灯复现。
  writeFileSync(
    shim,
    process.platform === "win32"
      ? `@"${process.execPath}" "${nextCli}" %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath}' '${nextCli}' "$@"\n`,
  );
  if (process.platform !== "win32") chmodSync(shim, 0o755);
  return {
    buildDir,
    run() {
      let result;
      for (const part of buildCommand.split(" && ")) {
        const [command, script, ...args] = part.split(" ");
        assert.equal(command, "node");
        result = spawnSync(
          process.execPath,
          [resolve(repositoryRoot, "apps/web", script), ...args],
          {
            cwd: webRoot,
            encoding: "utf8",
            timeout: 15_000,
            env: {
              ...process.env,
              PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
              MARKARTLAND_NEXT_DIST_DIR: distDir,
            },
          },
        );
        if (result.status !== 0) break;
      }
      return result;
    },
  };
}

// 复盘：docs/fixlog/2026-10-07-web-startup-build-cache.md。
test("regression: Web 重建保留编译缓存且先废弃旧成功标记（2026-10-07）", (t) => {
  const fixture = buildFixture(t, { warm: true });
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(fixture.buildDir, "cache/webpack/sentinel"), "utf8"),
    "compiled-modules",
  );
  assert.equal(readFileSync(join(fixture.buildDir, "BUILD_ID"), "utf8"), "new-build");
  assert.equal(
    JSON.parse(readFileSync(join(fixture.buildDir, "markartland-build.json"), "utf8")).version,
    1,
  );
});

test("首次构建没有缓存时仍生成新鲜度元数据", (t) => {
  const fixture = buildFixture(t);
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    Number.isFinite(
      Date.parse(
        JSON.parse(readFileSync(join(fixture.buildDir, "markartland-build.json"), "utf8")).builtAt,
      ),
    ),
  );
});

test("重建失败保留缓存但不留下旧成功标记", (t) => {
  const fixture = buildFixture(t, { warm: true, fail: true });
  const result = fixture.run();
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(fixture.buildDir, "BUILD_ID")), false);
  assert.equal(existsSync(join(fixture.buildDir, "markartland-build.json")), false);
  assert.equal(
    readFileSync(join(fixture.buildDir, "cache/webpack/sentinel"), "utf8"),
    "compiled-modules",
  );
});

test("隔离输出目录的缓存与元数据均归该目录", (t) => {
  const fixture = buildFixture(t, { warm: true, distDir: ".tmp/build" });
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(fixture.buildDir, "BUILD_ID"), "utf8"), "new-build");
  assert.equal(
    JSON.parse(readFileSync(join(fixture.buildDir, "markartland-build.json"), "utf8")).version,
    1,
  );
});
