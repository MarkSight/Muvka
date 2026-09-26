/**
 * 运行指定目录下的全部 `*.test.{js,mjs,cjs}`，是根 `pnpm test` 的第一步
 * （`node scripts/run-script-tests.mjs && turbo run test`）。
 *
 * 为什么不用 `node --test <dir>/*.test.js`：该 glob 依赖 shell 展开，Unix shell 会展开，
 * Windows 的 cmd 不展开，Node 会收到字面量并报找不到文件，导致 `pnpm test`（进而
 * `validateWorkspace` 与打包）在 Windows 上失败。这里在 JS 里递归枚举文件，再以显式文件列表
 * 交给 `node --test`（显式文件参数在 Node 18+ 各版本、各平台都稳定），新增的测试文件
 * （包括子目录中的）会被自动收纳。
 *
 * 失败汇聚：子进程非 0 退出即以同一退出码结束本脚本；目录下一个匹配文件都没有视为配置错误，
 * 直接退出 1，避免「测试没跑到」被当成通过。
 *
 * 用法：`node run-script-tests.mjs [dir]`。`dir` 相对当前工作目录解析（pnpm 运行脚本时即各包
 * 目录）；缺省时用本脚本所在的 `scripts/` 目录。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const selfDir = dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
const targetDir = arg ? (isAbsolute(arg) ? arg : resolve(process.cwd(), arg)) : selfDir;

const TEST_FILE = /\.test\.(c|m)?js$/;

/**
 * 递归收集目录下的测试文件。
 *
 * 跳过 `node_modules` 与 `.turbo`：前者会带出依赖包自带的测试，后者是构建缓存。
 */
function findTestFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // 依赖与构建缓存里的测试不属于本目录的测试集合。
      if (entry.name !== "node_modules" && entry.name !== ".turbo") {
        files.push(...findTestFiles(path));
      }
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

// 排序让不同平台的运行顺序一致，日志可直接比对。
const files = findTestFiles(targetDir).sort();

if (files.length === 0) {
  console.error(`未在 ${targetDir} 找到任何 *.test.{js,mjs,cjs}`);
  process.exit(1);
}

// 用 process.execPath 起同一个 node，不依赖 PATH；stdio 直通以便测试输出原样显示。
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
// status 为 null 表示被信号杀死（没有退出码），按失败处理而不是当成功。
process.exit(result.status ?? 1);
