#!/usr/bin/env node
/**
 * UI 改动的双模式视觉证据检查：改动命中 UI 路径时，任务记录必须有「视觉证据」节并对 Dark / Light
 * 各写一行（已目检 + 来源，或 未目检：<原因>），或整节写「不涉及：<理由>」。
 *
 * 进程角色：T5 收尾检查脚本（`node scripts/ui-evidence-check.mjs --task <任务记录>`，或
 * `pnpm check:ui-evidence -- --task <任务记录>`）；规则正本是 docs/design-rules/design-governance.md §4
 * 与 docs/dev-rules/development-workflow.md §3。
 * 数据通道：`--changed-files`（逗号分隔）或 `git diff --name-only HEAD` + 未跟踪文件 → 路径分类 →
 * 任务记录 Markdown → 裁决 → 退出码。
 * 边界：只核验「证据节存在且形式完整」，不判断截图是否真实、目检是否认真——那是自评；未目检如实写明
 * 不算失败，谎报才是。
 * 退出码：0 通过或 SKIP（未命中 UI 路径）；1 缺证据；2 用法错误（缺 `--task`、文件不存在）。
 * 被 `scripts/ui-evidence-check.test.mjs` 以函数级测试覆盖；`main` 只做参数解析与 IO。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 判定为 UI 路径的规则：Next 页面与布局（`app/**` 的 tsx，不含 route.ts 与测试）、全部组件、全部样式、
 * Tailwind 配置。路径用正斜杠比较（`git` 输出即正斜杠；`--changed-files` 里的反斜杠先归一）。
 */
const UI_PATH_RULES = [
  /^apps\/web\/src\/app\/.*\.tsx$/,
  /^apps\/web\/src\/components\/.*\.(tsx|css)$/,
  /^apps\/web\/src\/.*\.css$/,
  /^apps\/web\/tailwind\.config\.ts$/,
];

/** 测试、夹具与类型声明不算 UI 改动。 */
const NON_UI_FILE = /(\.test\.|\.spec\.|__fixtures__|__screenshots__|\.d\.ts$)/;

/** 把路径归一成正斜杠、去掉开头的 `./`。 */
function normalizePath(path) {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 把改动文件分成命中 UI 路径的与其余的。
 * @param {string[]} files 相对仓库根的路径
 * @returns {{ ui: string[]; other: string[] }}
 */
export function classifyChangedFiles(files) {
  const ui = [];
  const other = [];
  for (const raw of files) {
    const file = normalizePath(raw);
    if (!file) continue;
    const hit = !NON_UI_FILE.test(file) && UI_PATH_RULES.some((rule) => rule.test(file));
    (hit ? ui : other).push(file);
  }
  return { ui, other };
}

/**
 * 从任务记录 Markdown 里切出「视觉证据」节正文（标题可以是 `##` 或 `###`，到下一个同级或更高级标题为止）。
 * 没有该节返回 `null`。
 */
export function extractEvidenceSection(markdown) {
  const lines = markdown.split(/\r?\n/);
  // 不用 `\b`：JS 正则的 \b 只认 ASCII 词字符，跟在中文后面永远不成立。
  const start = lines.findIndex((line) => /^#{2,3}\s*视觉证据/.test(line));
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    const heading = line.match(/^(#+)\s/);
    if (heading && heading[1].length <= level) break;
    body.push(line);
  }
  return body.join("\n").trim();
}

/**
 * 裁决证据节：返回 `{ ok, reasons }`，`reasons` 是缺什么（给用户看的中文）。
 * 规则：`不涉及：<理由>` 直接通过；否则 Dark 与 Light 各需一行，行内含「已目检」或「未目检：<原因>」。
 */
export function evaluateEvidence(section) {
  if (section === null) return { ok: false, reasons: ["任务记录缺少「## 视觉证据」节"] };
  if (!section) return { ok: false, reasons: ["「视觉证据」节为空"] };
  if (/不涉及[：:]\s*\S/.test(section)) return { ok: true, reasons: [] };
  const reasons = [];
  for (const mode of ["Dark", "Light"]) {
    const line = section.split("\n").find((l) => new RegExp(`\\b${mode}\\b`, "i").test(l));
    if (!line) {
      reasons.push(`缺少 ${mode} 模式的证据行`);
      continue;
    }
    const inspected = /已目检/.test(line);
    const skipped = /未目检[：:]\s*\S/.test(line);
    if (!inspected && !skipped) {
      reasons.push(`${mode} 行必须写「已目检」+ 截图来源，或「未目检：<原因>」`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** 读 git 的改动集合：相对 HEAD 的已改文件 + 未跟踪文件。 */
function changedFilesFromGit() {
  const run = (args) =>
    execFileSync("git", args, { encoding: "utf8", windowsHide: true })
      .split(/\r?\n/)
      .filter(Boolean);
  return [
    ...run(["diff", "--name-only", "HEAD"]),
    ...run(["ls-files", "--others", "--exclude-standard"]),
  ];
}

/** 解析 `--task <path>` 与 `--changed-files a,b`。 */
function parseArgs(argv) {
  const args = { task: null, changedFiles: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--task") args.task = argv[++i] ?? null;
    else if (argv[i] === "--changed-files") args.changedFiles = argv[++i] ?? "";
  }
  return args;
}

/** 命令行入口：打印裁决并按文件头约定退出。 */
export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args.task) {
    console.error(
      "用法: node scripts/ui-evidence-check.mjs --task <任务记录.md> [--changed-files a,b]",
    );
    return 2;
  }
  if (!existsSync(args.task)) {
    console.error(`FAIL  任务记录不存在: ${args.task}`);
    return 2;
  }
  const files =
    args.changedFiles !== null
      ? args.changedFiles.split(",").filter((f) => f.trim())
      : changedFilesFromGit();
  const { ui } = classifyChangedFiles(files);
  if (ui.length === 0) {
    console.log("SKIP  ui-evidence: 改动未命中 UI 路径");
    return 0;
  }
  const verdict = evaluateEvidence(extractEvidenceSection(readFileSync(args.task, "utf8")));
  if (verdict.ok) {
    console.log(`PASS  ui-evidence: ${ui.length} 个 UI 文件，视觉证据节完整`);
    return 0;
  }
  console.error(
    `FAIL  ui-evidence: 改动命中 ${ui.length} 个 UI 文件（${ui.slice(0, 5).join(", ")}${ui.length > 5 ? " …" : ""}）`,
  );
  for (const reason of verdict.reasons) console.error(`      - ${reason}`);
  console.error("      规则: docs/design-rules/design-governance.md §4");
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main());
}
