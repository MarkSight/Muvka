/**
 * 统计 Git 跟踪文件的分类、行数与字节数，输出一张给维护者看的汇总表。
 *
 * 进程角色：维护辅助脚本，调用方是 `repo-stats.cmd`（双击运行）或 `node scripts/repository-stats.mjs`。
 * 数据来源：`git ls-files`，天然排除未跟踪与 `.gitignore` 忽略的文件；二进制文件只计文件数与字节，
 * 不进行数合计。
 * 不变量：`scripts/repository-stats.test.mjs` 守着分类口径、末行换行不多算一行、以及输出每行在默认
 * 命令行 80 列内（2026-06-23 双击窗口裁掉字节列之后定的，见
 * docs/fixlog/20260623-repo-stats-cmd-window-flash-exit.md）。
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

import { isBinary, trackedFiles } from "./repository-policy.mjs";

/** 有行数意义的源码扩展名。 */
const CODE_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".sql",
  ".ts",
  ".tsx",
]);

/** 文档扩展名；另外 `docs/` 下的任何文件都按文档归类。 */
const DOCUMENT_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
/** 配置扩展名，含 `.env` 示例与锁文件这类无扩展名靠 basename 识别的特例。 */
const CONFIG_EXTENSIONS = new Set([
  ".conf",
  ".editorconfig",
  ".env",
  ".example",
  ".gitignore",
  ".json",
  ".jsonc",
  ".lock",
  ".toml",
  ".yaml",
  ".yml",
]);

/** 平台脚本并入「代码」类统计。 */
const SCRIPT_EXTENSIONS = new Set([".bat", ".cmd", ".ps1", ".sh"]);
/** 媒体与字体等二进制资产，只计文件数与字节。 */
const ASSET_EXTENSIONS = new Set([
  ".avif",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".mp3",
  ".mp4",
  ".otf",
  ".png",
  ".svg",
  ".ttf",
  ".webp",
  ".woff",
  ".woff2",
]);

/** 输出表里的中文分类名。 */
const CATEGORY_LABELS = {
  code: "代码",
  document: "文档",
  config: "配置",
  asset: "资产",
  other: "其他",
};

/**
 * 按维护口径给一个跟踪路径分类，返回 `document`/`code`/`config`/`asset`/`other`。
 *
 * 判定有顺序：先文档（`docs/` 下即使扩展名是 `.ts` 也算文档），再代码，再配置，再资产，
 * 都不命中归 `other`（如 `LICENSE`）。先归一反斜杠再取小写扩展名，兼容 Windows 传入的路径。
 */
export function classifyPath(path) {
  const normalized = path.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const extension = extname(lower);
  const basename = lower.slice(lower.lastIndexOf("/") + 1);

  if (DOCUMENT_EXTENSIONS.has(extension) || normalized.startsWith("docs/")) {
    return "document";
  }
  if (CODE_EXTENSIONS.has(extension) || SCRIPT_EXTENSIONS.has(extension)) {
    return "code";
  }
  if (
    CONFIG_EXTENSIONS.has(extension) ||
    basename === "dockerfile" ||
    basename === "package-lock.json" ||
    basename === "pnpm-lock.yaml"
  ) {
    return "config";
  }
  if (ASSET_EXTENSIONS.has(extension)) {
    return "asset";
  }
  return "other";
}

/**
 * 数一个文本缓冲区的总行数与非空行数，单位是行。
 *
 * 先归一 CRLF/CR 为 LF；结尾换行不算出一行（`a\n` 是 1 行不是 2 行），空缓冲返回 0/0。
 * 调用方先用 `isBinary` 判过二进制，这里只处理文本。
 */
export function countTextLines(content) {
  if (content.length === 0) return { lines: 0, nonEmptyLines: 0 };

  const normalized = content.toString("utf8").replace(/\r\n|\r/g, "\n");
  const rows = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  return {
    lines: rows.length,
    nonEmptyLines: rows.filter((line) => line.trim().length > 0).length,
  };
}

/**
 * 新建一个空统计桶。
 *
 * 字段口径：`files` 文件数、`textFiles`/`binaryFiles` 文本与二进制文件数、
 * `bytes` 字节数（文本与二进制都计）、`lines`/`nonEmptyLines` 行数（只对文本文件计，单位行）。
 */
function createBucket() {
  return {
    files: 0,
    textFiles: 0,
    binaryFiles: 0,
    bytes: 0,
    lines: 0,
    nonEmptyLines: 0,
  };
}

/**
 * 汇总跟踪文件：按分类累计，再给一个总计。
 *
 * 文件清单与读取都走参数注入，测试用内存 Map 替换；文件读失败会抛出而不是跳过，
 * 免得统计结果静默缺文件。二进制文件只累加文件数与字节，不进行数。
 */
export function summarizeRepository({
  listTrackedFiles = trackedFiles,
  readFile = readFileSync,
  rootDir = process.cwd(),
} = {}) {
  const categories = {
    code: createBucket(),
    document: createBucket(),
    config: createBucket(),
    asset: createBucket(),
    other: createBucket(),
  };
  const total = createBucket();
  const files = listTrackedFiles({ rootDir });

  for (const path of files) {
    const content = readFile(path);
    const category = classifyPath(path);
    const bucket = categories[category];
    const binary = isBinary(content);

    for (const target of [bucket, total]) {
      target.files += 1;
      target.bytes += content.length;
      if (binary) {
        target.binaryFiles += 1;
      } else {
        const lineStats = countTextLines(content);
        target.textFiles += 1;
        target.lines += lineStats.lines;
        target.nonEmptyLines += lineStats.nonEmptyLines;
      }
    }
  }

  return { categories, total };
}

/** 数字带千分位，中文区域格式。 */
function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN").format(value);
}

/**
 * 估算字符串在终端里占的显示列数。
 *
 * 近似规则：码点 ≥ `0x1100` 的字符按 2 列算，其余 1 列。这是给本表的中文标签与数字列对齐用的
 * 估算，不追求全 Unicode 宽度表——个别符号（如弯引号、emoji）会偏 1 列，表头仍能对齐。
 */
export function displayWidth(text) {
  return Array.from(text).reduce((width, char) => {
    const codePoint = char.codePointAt(0);
    return width + (codePoint >= 0x1100 ? 2 : 1);
  }, 0);
}

/** 右对齐补齐到 `width` 列，用于数字列。 */
function padDisplayStart(text, width) {
  return `${" ".repeat(Math.max(0, width - displayWidth(text)))}${text}`;
}

/** 左对齐补齐到 `width` 列，用于标签列。 */
function padDisplayEnd(text, width) {
  return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`;
}

/**
 * 拼一行表格数据：分类名列宽 4，文件/文本/二进列宽 6，行数/非空列宽 9，字节列宽 11。
 *
 * 这些列宽与两空格分隔符是回归约束（20260623）：整行必须落在默认命令行 80 列内，
 * 字节列的 11 列要装得下当前规模的千分位数字。改动列宽前先跑 `repository-stats.test.mjs`。
 */
function formatRow(label, bucket) {
  return [
    padDisplayEnd(label, 4),
    padDisplayStart(formatNumber(bucket.files), 6),
    padDisplayStart(formatNumber(bucket.textFiles), 6),
    padDisplayStart(formatNumber(bucket.binaryFiles), 6),
    padDisplayStart(formatNumber(bucket.lines), 9),
    padDisplayStart(formatNumber(bucket.nonEmptyLines), 9),
    padDisplayStart(formatNumber(bucket.bytes), 11),
  ].join("  ");
}

/**
 * 渲染整张汇总表（含表头、分隔线与脚注），返回多行字符串。
 *
 * 分类顺序固定为 code → document → config → asset → other；`"-".repeat(63)` 是上述列宽与分隔符
 * 的合计宽度，与表头等宽。
 */
export function formatSummary(summary) {
  const lines = [
    "Git 跟踪文件统计（git ls-files；天然排除 .gitignore 忽略且未跟踪的文件）",
    "",
    [
      padDisplayEnd("分类", 4),
      padDisplayStart("文件", 6),
      padDisplayStart("文本", 6),
      padDisplayStart("二进", 6),
      padDisplayStart("行数", 9),
      padDisplayStart("非空", 9),
      padDisplayStart("字节", 11),
    ].join("  "),
    "-".repeat(63),
  ];

  for (const key of ["code", "document", "config", "asset", "other"]) {
    lines.push(formatRow(CATEGORY_LABELS[key], summary.categories[key]));
  }

  lines.push("-".repeat(63));
  lines.push(formatRow("总计", summary.total));
  lines.push("");
  lines.push("说明：行数只统计文本文件；二进制文件只计文件数和字节数。");
  return lines.join("\n");
}

/** CLI 入口：读当前仓库并打印汇总表。 */
function main() {
  const summary = summarizeRepository();
  console.log(formatSummary(summary));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
