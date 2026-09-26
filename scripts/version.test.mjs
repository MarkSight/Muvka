/**
 * 版本提升（`scripts/version.mjs`）的回归守卫：patch/minor 语义与清单发现范围。
 *
 * 为什么用真实临时文件：版本提升就地改写 `package.json`，只有真写盘才能验证「改到了哪些文件」。
 * 守护的契约：patch 只加第三位、minor 进第二位置零第三位；发现范围是根与 `apps`/`packages`
 * 下的 `package.json`；已退役目录缺清单、workspace 根不存在都不算错误。
 * 回归来源：docs/fixlog/20260807-版本清单发现修复.md。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bumpPackageVersions } from "./version.mjs";

/** 写一个最小清单；`private: true` 让它能被 bump 的目标发现逻辑接受。 */
async function writePackage(path, version) {
  await writeFile(path, `${JSON.stringify({ name: path, version, private: true }, null, 2)}\n`);
}

/** 读回清单里的 `version`，用于断言改动落在哪个文件上。 */
async function readVersion(path) {
  return JSON.parse(await readFile(path, "utf8")).version;
}

test("patch bump increments the third number across package files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-version-"));
  const root = join(dir, "package.json");
  const web = join(dir, "web.package.json");
  await writePackage(root, "0.3.7");
  await writePackage(web, "0.3.7");

  const result = await bumpPackageVersions({ bump: "patch", files: [root, web] });

  assert.equal(result.previousVersion, "0.3.7");
  assert.equal(result.nextVersion, "0.3.8");
  assert.equal(await readVersion(root), "0.3.8");
  assert.equal(await readVersion(web), "0.3.8");
});

test("minor bump increments the second number and resets patch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-version-"));
  const root = join(dir, "package.json");
  const desktop = join(dir, "desktop.package.json");
  await writePackage(root, "0.3.7");
  await writePackage(desktop, "0.3.7");

  const result = await bumpPackageVersions({ bump: "minor", files: [root, desktop] });

  assert.equal(result.previousVersion, "0.3.7");
  assert.equal(result.nextVersion, "0.4.0");
  assert.equal(await readVersion(root), "0.4.0");
  assert.equal(await readVersion(desktop), "0.4.0");
});

test("regression: missing manifest in a retired app directory does not break version bump（2026-08-07；fixlog: docs/fixlog/20260807-版本清单发现修复.md）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-version-discovery-"));
  const root = join(dir, "package.json");
  const web = join(dir, "apps", "web", "package.json");
  const desktopDir = join(dir, "apps", "desktop");
  const shared = join(dir, "packages", "shared", "package.json");

  await mkdir(join(dir, "apps", "web"), { recursive: true });
  await mkdir(desktopDir, { recursive: true }); // 已退役目录只留空目录，没有清单
  await mkdir(join(dir, "packages", "shared"), { recursive: true });
  await writePackage(root, "0.3.7");
  await writePackage(web, "0.3.7");
  await writePackage(shared, "0.3.7");

  const result = await bumpPackageVersions({ bump: "patch", rootDir: dir });

  assert.deepEqual(result.files, [root, web, shared]);
  assert.equal(result.nextVersion, "0.3.8");
  assert.equal(await readVersion(root), "0.3.8");
  assert.equal(await readVersion(web), "0.3.8");
  assert.equal(await readVersion(shared), "0.3.8");
  assert.equal(existsSync(join(desktopDir, "package.json")), false);
});

test("regression: absent workspace roots do not break version bump（2026-08-07；fixlog: docs/fixlog/20260807-版本清单发现修复.md）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-version-roots-"));
  const root = join(dir, "package.json");
  await writePackage(root, "0.3.7");

  // 目录里只有根清单：`apps`/`packages` 根本不存在，发现逻辑不能因此报错。
  const result = await bumpPackageVersions({ bump: "patch", rootDir: dir });

  assert.deepEqual(result.files, [root]);
  assert.equal(result.nextVersion, "0.3.8");
  assert.equal(await readVersion(root), "0.3.8");
});
