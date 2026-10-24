import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { resolvePnpmCommand } from "./muvka.mjs";
import {
  assertInside,
  buildObfuscatedBoot,
  publishStage,
  requiredPortablePaths,
  resolvePortableWebDistDir,
} from "./package-portable.mjs";
import { resolveRuntimeLayout } from "./runtime-host.mjs";

function fixture(t, { previous = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-portable-publish-")));
  const releaseRoot = join(root, "release");
  const releaseName = "fixture-portable";
  const stage = join(releaseRoot, ".stage");
  const finalDir = join(releaseRoot, releaseName);
  const makeTree = (directory, contents) => {
    mkdirSync(join(directory, "store", "first"), { recursive: true });
    mkdirSync(join(directory, "store", "second"), { recursive: true });
    writeFileSync(join(directory, "store", "first", "payload.txt"), contents);
    writeFileSync(join(directory, "store", "second", "payload.txt"), contents);
    symlinkSync(join(directory, "store", "first"), join(directory, "first"), "junction");
    symlinkSync(join(directory, "store", "second"), join(directory, "second"), "junction");
  };
  makeTree(stage, "new");
  if (previous) makeTree(finalDir, "old");
  t.after(() => {
    // macOS 上 tmpdir() 是 /var/... 而 realpathSync 后是 /private/var/...，父路径须同样解析再比较
    assertInside(realpathSync(tmpdir()), root);
    rmSync(root, { recursive: true, force: true });
  });
  const verify = (directory) => {
    for (const name of ["first", "second"]) {
      assertInside(directory, realpathSync(join(directory, name)));
      assert.equal(readFileSync(join(directory, name, "payload.txt"), "utf8"), "new");
    }
  };
  return { releaseRoot, releaseName, stage, finalDir, verify };
}

// 复盘：docs/fixlog/2026-09-30-audit-auth-portable-relocation.md
test("regression: 便携依赖真实发布后搬移并移除原路径仍能执行入口（2026-09-30）", async (t) => {
  const portable = await import("./package-portable.mjs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-portable-move-")));
  t.after(() => {
    // macOS 上 tmpdir() 是 /var/... 而 realpathSync 后是 /private/var/...，父路径须同样解析再比较
    assertInside(realpathSync(tmpdir()), root);
    rmSync(root, { recursive: true, force: true });
  });
  const releaseRoot = join(root, "release");
  const stage = join(releaseRoot, ".stage");
  const web = join(stage, "app", "apps", "web");
  mkdirSync(web, { recursive: true });
  portable.deployPortableDependencies(web, {
    runDeploy: (args) => {
      // 替身只模拟依赖布局；执行的是生产 deploy 参数 owner、真实 FS 和 publish/Node。
      const hoisted = args.includes("--config.node-linker=hoisted") && !args.includes("--legacy");
      const nextRoot = hoisted
        ? join(web, "node_modules", "next")
        : join(web, "node_modules", ".pnpm", "next", "node_modules", "next");
      mkdirSync(join(nextRoot, "dist", "bin"), { recursive: true });
      writeFileSync(join(nextRoot, "dist", "bin", "next"), "console.log('MOVED_NEXT_OK');\n");
      if (!hoisted) symlinkSync(nextRoot, join(web, "node_modules", "next"), "junction");
    },
  });
  const releaseName = "fixture-portable";
  const layout = (dir) => resolveRuntimeLayout({ root: join(dir, "app"), env: {}, home: root });
  const verify = (dir) => {
    portable.assertPortableTreeHasNoLinks(dir);
    const value = layout(dir);
    const result = spawnSync(process.execPath, [value.nextBin], {
      cwd: value.webDir,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /MOVED_NEXT_OK/);
  };
  publishStage(stage, { releaseRoot, releaseName, verify });
  const original = join(releaseRoot, releaseName);
  const moved = join(root, "另一位置", "搬移后的包");
  mkdirSync(join(root, "另一位置"), { recursive: true });
  assertInside(root, original);
  assertInside(root, moved);
  renameSync(original, moved);
  assert.equal(existsSync(original), false);
  verify(moved);
});

test("便携依赖拒绝残留链接且保留旧发布包", async (t) => {
  const portable = await import("./package-portable.mjs");
  const value = fixture(t);
  assert.throws(() => portable.assertPortableTreeHasNoLinks(value.stage), /not relocatable/);
  assert.equal(readFileSync(join(value.finalDir, "first", "payload.txt"), "utf8"), "old");
});

test("真实离线pnpm hoisted部署保留循环与嵌套版本解析，搬移无需原目录", async (t) => {
  const portable = await import("./package-portable.mjs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-portable-hoisted-")));
  t.after(() => {
    // macOS 上 tmpdir() 是 /var/... 而 realpathSync 后是 /private/var/...，父路径须同样解析再比较
    assertInside(realpathSync(tmpdir()), root);
    rmSync(root, { recursive: true, force: true });
  });
  const write = (name, body) => {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  };
  const manifest = (name, value) => write(name, JSON.stringify(value));
  const packageManager = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ).packageManager;
  manifest("package.json", { name: "portable-fixture", private: true, packageManager });
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  manifest("apps/web/package.json", {
    name: "@muvka/web",
    version: "1.0.0",
    dependencies: { a: "workspace:*", b: "workspace:*" },
  });
  for (const [name, other, version] of [
    ["a", "b", "1.0.0"],
    ["b", "a", "2.0.0"],
  ]) {
    manifest(`packages/${name}/package.json`, {
      name,
      version: "1.0.0",
      main: "index.cjs",
      dependencies: { [other]: "workspace:*", leaf: `file:../../fixtures/leaf-${version}` },
    });
    write(
      `packages/${name}/index.cjs`,
      `exports.name='${name}';exports.peer=()=>require('${other}').name;exports.leaf=()=>require('leaf');\n`,
    );
    manifest(`fixtures/leaf-${version}/package.json`, { name: "leaf", version, main: "index.cjs" });
    write(`fixtures/leaf-${version}/index.cjs`, `module.exports='${version}';\n`);
  }
  const runPnpm = (args) => {
    const [command, commandArgs, options] = resolvePnpmCommand(args);
    const result = spawnSync(command, commandArgs, {
      ...options,
      cwd: root,
      env: {
        ...process.env,
        CI: "true",
        COREPACK_ENABLE_NETWORK: "0",
        npm_config_registry: "http://127.0.0.1:1",
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  };
  const store = join(root, "store");
  runPnpm(["install", "--lockfile-only", "--offline", "--ignore-scripts", "--store-dir", store]);
  const lockBefore = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const releaseRoot = join(root, "release");
  const stage = join(releaseRoot, ".stage");
  const web = join(stage, "app", "apps", "web");
  portable.deployPortableDependencies(web, {
    runDeploy: (args) =>
      runPnpm([...args.slice(0, -1), "--offline", "--store-dir", store, args.at(-1)]),
  });
  assert.equal(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"), lockBefore);
  const verify = (directory) => {
    portable.assertPortableTreeHasNoLinks(directory);
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        "const a=require('a'),b=require('b');console.log(a.peer(),b.peer(),a.leaf(),b.leaf());",
      ],
      { cwd: join(directory, "app", "apps", "web"), encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "b a 1.0.0 2.0.0");
  };
  const releaseName = "fixture-portable";
  publishStage(stage, { releaseRoot, releaseName, verify });
  const final = join(releaseRoot, releaseName);
  const moved = join(root, "moved");
  assertInside(root, final);
  assertInside(root, moved);
  renameSync(final, moved);
  assert.equal(existsSync(final), false);
  verify(moved);
});

// 复盘：docs/fixlog/2026-09-30-audit-auth-portable-publish.md
for (const phase of ["unlink", "symlink", "verify"]) {
  test(`regression: 发布rename后${phase}失败恢复旧好包并保留失败诊断（2026-09-30）`, (t) => {
    const value = fixture(t);
    let calls = 0;
    const fileSystem = { renameSync, rmSync, unlinkSync, symlinkSync };
    if (phase !== "verify") {
      const name = phase === "unlink" ? "unlinkSync" : "symlinkSync";
      const native = fileSystem[name];
      fileSystem[name] = (...args) => {
        if (++calls === 2) throw new Error(`fixture_${phase}_failed`);
        return native(...args);
      };
    }
    assert.throws(
      () =>
        publishStage(value.stage, {
          ...value,
          fileSystem,
          verify:
            phase === "verify"
              ? () => {
                  throw new Error("fixture_verify_failed");
                }
              : value.verify,
        }),
      /fixture_.*_failed/,
    );
    assert.equal(readFileSync(join(value.finalDir, "first", "payload.txt"), "utf8"), "old");
    assert.equal(readFileSync(join(value.finalDir, "second", "payload.txt"), "utf8"), "old");
    assert.ok(readdirSync(value.releaseRoot).some((name) => name.includes("-failed-")));
    assert.ok(!readdirSync(value.releaseRoot).some((name) => name.includes("-previous-")));
  });
}

test("regression: 首次发布复验失败隔离失败包且没有正式READY目录（2026-09-30）", (t) => {
  const value = fixture(t, { previous: false });
  assert.throws(
    () =>
      publishStage(value.stage, {
        ...value,
        verify: () => {
          throw new Error("first_verify_failed");
        },
      }),
    /first_verify_failed/,
  );
  assert.equal(existsSync(value.finalDir), false);
  assert.ok(readdirSync(value.releaseRoot).some((name) => name.includes("-failed-")));
});

test("成功发布重建真实junction并清理旧备份", (t) => {
  const value = fixture(t);
  publishStage(value.stage, value);
  value.verify(value.finalDir);
  assert.deepEqual(readdirSync(value.releaseRoot), [value.releaseName]);
});

test("staging改名失败也原子恢复旧目录", (t) => {
  const value = fixture(t);
  const fileSystem = {
    rmSync,
    unlinkSync,
    symlinkSync,
    renameSync: (from, to) => {
      if (from === value.stage) throw new Error("fixture_stage_rename_failed");
      renameSync(from, to);
    },
  };
  assert.throws(
    () => publishStage(value.stage, { ...value, fileSystem }),
    /fixture_stage_rename_failed/,
  );
  assert.equal(readFileSync(join(value.finalDir, "first", "payload.txt"), "utf8"), "old");
  assert.equal(existsSync(value.stage), true);
  assert.ok(!readdirSync(value.releaseRoot).some((name) => name.includes("-previous-")));
});

test("坏包隔离失败不覆盖旧备份或误报恢复成功", (t) => {
  const value = fixture(t);
  const fileSystem = {
    rmSync,
    unlinkSync,
    symlinkSync,
    renameSync: (from, to) => {
      if (to.includes("-failed-")) throw new Error("fixture_quarantine_failed");
      renameSync(from, to);
    },
  };
  assert.throws(
    () =>
      publishStage(value.stage, {
        ...value,
        fileSystem,
        verify: () => {
          throw new Error("fixture_verify_failed");
        },
      }),
    (error) => {
      assert.equal(error.code, "PORTABLE_PUBLISH_ROLLBACK_FAILED");
      assert.match(error.message, /fixture_quarantine_failed/);
      return true;
    },
  );
  assert.ok(readdirSync(value.releaseRoot).some((name) => name.includes("-previous-")));
  assert.equal(existsSync(value.finalDir), true);
});

test("复验成功后备份清理失败保留新好包，不能用半删旧备份回滚", (t) => {
  const value = fixture(t);
  const fileSystem = {
    renameSync,
    unlinkSync,
    symlinkSync,
    rmSync: (path) => {
      unlinkSync(join(path, "store", "first", "payload.txt"));
      throw new Error("fixture_backup_cleanup_failed");
    },
  };
  assert.throws(
    () => publishStage(value.stage, { ...value, fileSystem }),
    /fixture_backup_cleanup_failed/,
  );
  value.verify(value.finalDir);
});

test("回滚rename失败明确报告恢复失败并保留旧备份与坏包", (t) => {
  const value = fixture(t);
  const fileSystem = {
    rmSync,
    unlinkSync,
    symlinkSync,
    renameSync: (from, to) => {
      if (from.includes("-previous-")) throw new Error("fixture_restore_failed");
      renameSync(from, to);
    },
  };
  assert.throws(
    () =>
      publishStage(value.stage, {
        ...value,
        fileSystem,
        verify: () => {
          throw new Error("fixture_verify_failed");
        },
      }),
    (error) => {
      assert.equal(error.code, "PORTABLE_PUBLISH_ROLLBACK_FAILED");
      assert.match(error.message, /fixture_restore_failed/);
      return true;
    },
  );
  assert.equal(existsSync(value.finalDir), false);
  assert.ok(readdirSync(value.releaseRoot).some((name) => name.includes("-previous-")));
  assert.ok(readdirSync(value.releaseRoot).some((name) => name.includes("-failed-")));
});

test("发布路径逃逸在任何改名或递归删除前拒绝", (t) => {
  const value = fixture(t);
  const fileSystem = Object.fromEntries(
    ["renameSync", "rmSync", "unlinkSync", "symlinkSync"].map((name) => [
      name,
      () => {
        assert.fail("unsafe filesystem operation");
      },
    ]),
  );
  assert.throws(
    () => publishStage(value.stage, { ...value, releaseName: "../outside", fileSystem }),
    /Unsafe portable path/,
  );
});

test("portable path guard rejects paths outside the staging root", () => {
  const parent = resolve("release");
  assert.doesNotThrow(() => assertInside(parent, resolve(parent, "stage")));
  assert.throws(() => assertInside(parent, parent), /Unsafe portable path/);
  assert.throws(
    () => assertInside(parent, resolve(parent, "..", "source")),
    /Unsafe portable path/,
  );
  if (process.platform === "win32") {
    assert.throws(() => assertInside("C:\\release", "D:\\stage"), /Unsafe portable path/);
  }
});

test("portable manifest requires every runtime component that can fail after launch", () => {
  assert.deepEqual(requiredPortablePaths(), [
    "Muvka.exe",
    "runtime/node.exe",
    "runtime/boot.cjs",
    "app/package.json",
    "app/scripts/runtime-host.mjs",
    "app/apps/web/.next/BUILD_ID",
    "app/apps/web/node_modules/next/dist/bin/next",
    "app/apps/web/node_modules/better-sqlite3/package.json",
  ]);
});

test("portable boot carries compressed code without readable policy source", () => {
  const boot = buildObfuscatedBoot("export const secretName = 'TRIAL_EXPIRED';");
  assert.match(boot, /gunzipSync/);
  assert.doesNotMatch(boot, /TRIAL_EXPIRED|secretName|2026-09-30/);
});

// 复盘：docs/fixlog/2026-10-09-build-overwrites-serving-next.md——打包也是会写 apps/web/.next
// 的路径，必须与 next-build 用同一个「运行实例存活则改道 .next-verify」的决策。
test("portable web dist dir redirects to .next-verify only while a serving lock is alive", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mal-portable-dist-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const emptyDataRoot = join(root, "data-empty");
  mkdirSync(emptyDataRoot, { recursive: true });
  assert.equal(resolvePortableWebDistDir({ MUVKA_DATA_DIR: emptyDataRoot }).distDir, ".next");

  const servingDataRoot = join(root, "data-serving");
  mkdirSync(servingDataRoot, { recursive: true });
  writeFileSync(
    join(servingDataRoot, "runtime-host.json"),
    JSON.stringify({ product: "muvka", pid: process.pid, port: 4520, token: "t" }),
  );
  const resolved = resolvePortableWebDistDir({ MUVKA_DATA_DIR: servingDataRoot });
  assert.equal(resolved.distDir, ".next-verify");
  assert.equal(resolved.servingLock.pid, process.pid);
});
