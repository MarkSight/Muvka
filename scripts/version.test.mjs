import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bumpPackageVersions } from "./version.mjs";

async function writePackage(path, version) {
  await writeFile(
    path,
    `${JSON.stringify({ name: path, version, private: true }, null, 2)}\n`,
  );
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
