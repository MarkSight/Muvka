import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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

function buildFixture(
  t,
  { warm = false, fail = false, distDir = ".next", serving = false, servingElsewhere = false } = {},
) {
  // macOS 上子进程 cwd 呈 /private/var/... 而 mkdtemp 返回 /var/...，两形态不一致会让
  // 避让判定的目录比较漏配；创建时统一解析成同一形态。
  const webRoot = realpathSync(mkdtempSync(join(tmpdir(), "muvka-next-cache-")));
  t.after(() => rmSync(webRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  // 数据根也隔离：否则开发机真有运行实例时，避让判定会让默认用例意外改道，用例结果随环境波动。
  const dataRoot = mkdtempSync(join(tmpdir(), "muvka-next-data-"));
  t.after(() =>
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );
  const buildDir = join(webRoot, distDir);
  const verifyDir = join(webRoot, ".next-verify");
  // servingElsewhere：锁存活，但它服务的 web 目录不是本次构建的目录——不得改道。
  if (serving || servingElsewhere) {
    writeFileSync(
      join(dataRoot, "runtime-host.json"),
      JSON.stringify({ product: "muvka", pid: process.pid, port: 4520, token: "t" }),
    );
  }
  const runtimeWebDir = servingElsewhere
    ? join(mkdtempSync(join(tmpdir(), "muvka-next-elsewhere-")), "web")
    : webRoot;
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
    writeFileSync(join(buildDir, "muvka-build.json"), '{"version":1,"builtAt":"old"}');
  }
  // 框架边界用替身，真实执行 package build 与包装进程；不模拟包装器的缓存处理。
  const nextCli = join(nextDir, "dist", "bin", "next");
  writeFileSync(
    nextCli,
    `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = path.join(process.cwd(), process.env.MUVKA_NEXT_DIST_DIR || ".next");
    assert.deepEqual(process.argv.slice(2), ["build"]);
    if (${warm}) assert.equal(fs.readFileSync(path.join(dir, "cache/webpack/sentinel"), "utf8"), "compiled-modules");
    assert.equal(fs.existsSync(path.join(dir, "BUILD_ID")), false);
    assert.equal(fs.existsSync(path.join(dir, "muvka-build.json")), false);
    if (${fail}) process.exit(7);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "BUILD_ID"), "new-build");
    // 真实 Next 每次构建都会按实际 distDir 重写 next-env.d.ts 的 routes 引用；替身复现这一行为。
    fs.writeFileSync(
      "next-env.d.ts",
      '/// <reference path="./' + path.basename(dir) + '/types/routes.d.ts" />\\n',
    );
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
    verifyDir,
    webRoot,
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
              MUVKA_NEXT_DIST_DIR: distDir,
              MUVKA_DATA_DIR: dataRoot,
              MUVKA_RUNTIME_WEB_DIR: runtimeWebDir,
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
    JSON.parse(readFileSync(join(fixture.buildDir, "muvka-build.json"), "utf8")).version,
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
        JSON.parse(readFileSync(join(fixture.buildDir, "muvka-build.json"), "utf8")).builtAt,
      ),
    ),
  );
});

test("重建失败保留缓存但不留下旧成功标记", (t) => {
  const fixture = buildFixture(t, { warm: true, fail: true });
  const result = fixture.run();
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(fixture.buildDir, "BUILD_ID")), false);
  assert.equal(existsSync(join(fixture.buildDir, "muvka-build.json")), false);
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
    JSON.parse(readFileSync(join(fixture.buildDir, "muvka-build.json"), "utf8")).version,
    1,
  );
});

// 复盘：docs/fixlog/2026-10-09-build-overwrites-serving-next.md——锁内存活的服务实例正把
// `.next` 当工作目录，包装器必须把本次构建改道 `.next-verify`，且不碰 `.next` 的任何文件。
test("regression: 运行实例存活时构建改道 .next-verify 不覆盖服务的 .next（2026-10-09）", (t) => {
  const fixture = buildFixture(t, { serving: true });
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(fixture.verifyDir, "BUILD_ID"), "utf8"), "new-build");
  assert.equal(
    JSON.parse(readFileSync(join(fixture.verifyDir, "muvka-build.json"), "utf8")).version,
    1,
  );
  assert.equal(existsSync(join(fixture.webRoot, ".next")), false);
});

test("运行实例的锁属于别的 web 目录时不改道", (t) => {
  const fixture = buildFixture(t, { servingElsewhere: true });
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(fixture.buildDir, "BUILD_ID"), "utf8"), "new-build");
  assert.equal(existsSync(join(fixture.verifyDir)), false);
});

const NEXT_ENV_DOT_NEXT = '/// <reference path="./.next/types/routes.d.ts" />\n';

// 复盘：docs/fixlog/2026-10-09-build-overwrites-serving-next.md——改道构建会让 Next 把跟踪文件
// next-env.d.ts 的 routes 引用写成隔离目录；悬空引用让别的 checkout 的 typecheck 报 TS6053
//（2026-10-09 主仓实测）。改道构建后必须恢复原文件，普通构建维持 Next 的正常刷新。
test("regression: 改道构建后 next-env.d.ts 的 routes 引用保持指向 .next（2026-10-09）", (t) => {
  const fixture = buildFixture(t, { serving: true });
  writeFileSync(join(fixture.webRoot, "next-env.d.ts"), NEXT_ENV_DOT_NEXT, "utf8");
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(fixture.webRoot, "next-env.d.ts"), "utf8"), NEXT_ENV_DOT_NEXT);
});

test("普通构建保留 Next 对 next-env.d.ts 的刷新", (t) => {
  const fixture = buildFixture(t);
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    readFileSync(join(fixture.webRoot, "next-env.d.ts"), "utf8"),
    /\.next\/types\/routes\.d\.ts/,
  );
});
