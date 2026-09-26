/**
 * 版本号自增：把根与各工作区包 `package.json` 的 `version` 同步推进一个 patch 或 minor。
 *
 * 进程角色：构建/发布辅助脚本。调用方是 `scripts/markartland.mjs` 的 `commitPatchVersionBump`
 * （提交集成时随 PR 一起做 patch 自增），也可直接 `node scripts/version.mjs patch|minor`。
 * 生成物就是被改写的 `package.json` 本身：只替换 `version` 字段的文本，保留键顺序与格式。
 *
 * 不变量：所有被发现的包必须版本一致，否则抛错、一个文件都不写——避免半套版本被提交。
 * 只支持 patch 与 minor；major 需人工决定，脚本拒绝执行。
 */
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 相对仓库根扫描版本的目录；根 `package.json` 始终在列。 */
const DEFAULT_PACKAGE_DIRS = ["apps", "packages"];

/**
 * 解析 `MAJOR.MINOR.PATCH`。
 *
 * 带预发布后缀（`-beta.1`）或不完整版本直接抛错，不猜测语义。
 */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`Expected MAJOR.MINOR.PATCH version, got ${version}`);
  }
  return match.slice(1).map(Number);
}

/**
 * 按 `bump` 计算下一个版本号。
 *
 * `patch` 只加第三位；`minor` 加第二位并把第三位归零（前两位保持，如 0.3.7 → 0.4.0）。
 * 其他取值抛错，不做默认兜底。
 */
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

/**
 * 列出参与版本同步的 `package.json` 绝对路径：根 + `apps/*` + `packages/*`。
 *
 * `apps`/`packages` 目录不存在时跳过而不是失败（回归：2026-08-07 版本清单发现修复，
 * 见 docs/fixlog/20260807-版本清单发现修复.md）；子目录里没有 `package.json` 的也跳过，
 * 所以退役的应用目录（如 `apps/desktop`）不会阻断自增。
 */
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

/** 读文本与解析后的 JSON 两份，改写时用文本以保留原有格式。 */
async function readPackage(path) {
  const text = await readFile(path, "utf8");
  return { text, json: JSON.parse(text) };
}

/**
 * 把文本里第一个精确匹配的 `"version": "<previousVersion>"` 换成新版本。
 *
 * 用正则改文本而不是序列化 JSON，避免重排键与改动缩进；找不到旧版本号就抛错，
 * 防止静默漏改某个包。
 */
function replaceVersion(text, previousVersion, version) {
  const pattern = new RegExp(`("version"\\s*:\\s*)"${previousVersion}"`);
  if (!pattern.test(text)) {
    throw new Error(`Could not find version ${previousVersion} in package file.`);
  }
  return text.replace(pattern, `$1"${version}"`);
}

/**
 * 把各包版本号推进一位，并写回给定的或自动发现的包文件。
 *
 * `files` 缺省时扫描仓库；传入时以传入清单为准（测试与调用方用来限定范围）。
 * 先校验所有包版本一致，再统一改写：不一致直接抛错，不会只改一部分留下半套版本。
 * 返回 `{ previousVersion, nextVersion, files }`；写文件失败时已写的不会回滚。
 */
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

/** CLI 入口：bump 取 `argv[2]`，改完后打印 `旧 -> 新`；失败由调用处统一打印并退出 1。 */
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
