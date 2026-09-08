import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 跨平台运行某目录下的 *.test.{js,mjs,cjs}。
//
// 不能用 `node --test <dir>/*.test.js`：该 glob 依赖 shell 展开，Unix shell 会展开，但
// Windows 的 cmd 不展开，Node 会收到字面量而报 "Could not find <dir>/*.test.js"，导致
// `pnpm test`（进而 validateWorkspace → 打包）在 Windows 上失败。这里在 JS 里自己递归枚举文件，
// 再以显式文件列表交给 `node --test`（显式文件参数在 Node 18+ 各版本、各平台都稳定），
// 并自动收纳新增的测试文件（包括子目录中的）。
//
// 用法：node run-script-tests.mjs [dir]
//   dir 相对当前工作目录（pnpm 运行脚本时即各包目录）解析；缺省时用本脚本所在的 scripts/ 目录。

const selfDir = dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
const targetDir = arg ? (isAbsolute(arg) ? arg : resolve(process.cwd(), arg)) : selfDir;

const TEST_FILE = /\.test\.(c|m)?js$/;

/**
 * Recursively find all test files under a directory.
 */
function findTestFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip node_modules and .turbo
      if (entry.name !== "node_modules" && entry.name !== ".turbo") {
        files.push(...findTestFiles(path));
      }
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

const files = findTestFiles(targetDir).sort();

if (files.length === 0) {
  console.error(`未在 ${targetDir} 找到任何 *.test.{js,mjs,cjs}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
