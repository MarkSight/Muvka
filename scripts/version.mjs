import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PACKAGE_DIRS = ["apps", "packages"];

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`Expected MAJOR.MINOR.PATCH version, got ${version}`);
  }
  return match.slice(1).map(Number);
}

function nextVersion(version, bump) {
  const [major, minor, patch] = parseVersion(version);
  if (bump === "patch") {
    return `${major}.${minor}.${patch + 1}`;
  }
  if (bump === "minor") {
    return `${major}.${minor + 1}.0`;
  }
  throw new Error(`Unsupported bump "${bump}". Use "patch" or "minor".`);
}

async function discoverPackageFiles(rootDir) {
  const files = [join(rootDir, "package.json")];

  for (const packageDir of DEFAULT_PACKAGE_DIRS) {
    const absolutePackageDir = join(rootDir, packageDir);
    let entries = [];
    try {
      entries = await readdir(absolutePackageDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") {
        continue;
      }
      throw error;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const packageFile = join(absolutePackageDir, entry.name, "package.json");
        if (existsSync(packageFile)) files.push(packageFile);
      }
    }
  }

  return files;
}

async function readPackage(path) {
  const text = await readFile(path, "utf8");
  return { text, json: JSON.parse(text) };
}

function replaceVersion(text, previousVersion, version) {
  const pattern = new RegExp(`("version"\\s*:\\s*)"${previousVersion}"`);
  if (!pattern.test(text)) {
    throw new Error(`Could not find version ${previousVersion} in package file.`);
  }
  return text.replace(pattern, `$1"${version}"`);
}

export async function bumpPackageVersions({ bump, files, rootDir = process.cwd() }) {
  const packageFiles = files ?? (await discoverPackageFiles(rootDir));
  const packages = await Promise.all(packageFiles.map(readPackage));
  const versions = new Set(packages.map((pkg) => pkg.json.version));

  if (versions.size !== 1) {
    throw new Error(`Package versions are not synchronized: ${[...versions].join(", ")}`);
  }

  const previousVersion = packages[0].json.version;
  const version = nextVersion(previousVersion, bump);

  await Promise.all(
    packages.map(({ text }, index) =>
      writeFile(packageFiles[index], replaceVersion(text, previousVersion, version)),
    ),
  );

  return { previousVersion, nextVersion: version, files: packageFiles };
}

async function main() {
  const bump = process.argv[2];
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = await bumpPackageVersions({ bump, rootDir });
  console.log(`${result.previousVersion} -> ${result.nextVersion}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
