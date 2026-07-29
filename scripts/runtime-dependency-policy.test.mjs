import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const retiredRuntime = ["ele", "ctron"].join("");
const RUNTIME_PACKAGE = new RegExp(
  `^(?:${retiredRuntime}|${retiredRuntime}-builder|${retiredRuntime}-forge|@${retiredRuntime}/)`,
  "i",
);
const RUNTIME_REFERENCE = new RegExp(
  `(?:${retiredRuntime}-builder|${retiredRuntime}-forge|${retiredRuntime}_RUN_AS_NODE|@${retiredRuntime}/|\\b${retiredRuntime}(?:\\.exe)?\\b)`,
  "i",
);
const compatibilityDataPackage = `${retiredRuntime}-to-chromium`;

function read(path) {
  return readFileSync(path, "utf8");
}

function packageManifests() {
  const roots = [".", "apps", "packages"];
  return roots.flatMap((root) => {
    if (root === ".") return ["package.json"];
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, "package.json"))
      .filter(existsSync);
  });
}

test("browser runtime dependency policy excludes desktop runtime packages", () => {
  for (const path of packageManifests()) {
    const manifest = JSON.parse(read(path));
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      for (const dependency of Object.keys(manifest[section] ?? {})) {
        assert.doesNotMatch(dependency, RUNTIME_PACKAGE, `${path} ${section}`);
      }
    }
  }

  const workspace = read("pnpm-workspace.yaml");
  assert.doesNotMatch(workspace, RUNTIME_PACKAGE);
});

test("lockfile permits only browserslist compatibility data with the historical name", () => {
  const lockfile = read("pnpm-lock.yaml");
  const runtimePackageLines = lockfile
    .split(/\r?\n/)
    .filter((line) =>
      new RegExp(
        `^\\s{2}(?:${retiredRuntime}(?:@|:|$)|${retiredRuntime}-builder|${retiredRuntime}-forge|@${retiredRuntime}/)`,
        "i",
      ).test(line),
    );
  assert.deepEqual(runtimePackageLines, []);

  const compatibilityLines = lockfile
    .split(/\r?\n/)
    .filter((line) => line.includes(compatibilityDataPackage));
  assert.ok(
    compatibilityLines.length > 0,
    "browserslist compatibility data is expected in the lockfile",
  );
  assert.match(
    lockfile,
    new RegExp(
      `browserslist@[^\\n]+:\\r?\\n\\s+dependencies:[\\s\\S]*?${compatibilityDataPackage}:`,
    ),
  );
});

test("one-click entrypoints and release workflow do not invoke a desktop runtime", () => {
  const activeEntrypoints = [
    "markartland.cmd",
    "scripts/markartland.mjs",
    "scripts/runtime-host.mjs",
    ".github/workflows/release.yml",
  ];
  for (const path of activeEntrypoints) {
    assert.doesNotMatch(read(path), RUNTIME_REFERENCE, path);
  }

  const launcher = read("scripts/markartland.mjs");
  assert.match(launcher, /if \(command === "install"\) return installWorkspace\(\);/);
  assert.match(launcher, /if \(command === "start-desktop"\) return startDesktop\(\);/);
  assert.match(launcher, /openSystemBrowser\(runtime\.origin\);/);
  assert.match(
    launcher,
    /pnpmWithRegistryFallback\(\["install", "--ignore-scripts"\], \{ label: "Install dependencies" \}\);/,
  );
  assert.match(launcher, /installSqlitePrebuild\(\);/);
  assert.doesNotMatch(launcher, /node-gyp/i);
});
