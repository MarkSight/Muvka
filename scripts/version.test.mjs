import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bumpPackageVersions } from "./version.mjs";

async function writePackage(path, version) {
  await writeFile(path, `${JSON.stringify({ name: path, version, private: true }, null, 2)}\n`);
}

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
  await mkdir(desktopDir, { recursive: true });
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

  const result = await bumpPackageVersions({ bump: "patch", rootDir: dir });

  assert.deepEqual(result.files, [root]);
  assert.equal(result.nextVersion, "0.3.8");
  assert.equal(await readVersion(root), "0.3.8");
});
