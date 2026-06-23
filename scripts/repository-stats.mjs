import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

import { isBinary, trackedFiles } from "./repository-policy.mjs";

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

const DOCUMENT_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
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

const SCRIPT_EXTENSIONS = new Set([".bat", ".cmd", ".ps1", ".sh"]);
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

const CATEGORY_LABELS = {
  code: "代码",
  document: "文档",
  config: "配置",
  asset: "资产",
  other: "其他",
};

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

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN").format(value);
}

export function displayWidth(text) {
  return Array.from(text).reduce((width, char) => {
    const codePoint = char.codePointAt(0);
    return width + (codePoint >= 0x1100 ? 2 : 1);
  }, 0);
}

function padDisplayStart(text, width) {
  return `${" ".repeat(Math.max(0, width - displayWidth(text)))}${text}`;
}

function padDisplayEnd(text, width) {
  return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`;
}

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

function main() {
  const summary = summarizeRepository();
  console.log(formatSummary(summary));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
