/**
 * 仓库策略执行者：行尾策略、SKILL.md frontmatter 与生产标记的一致性。
 *
 * 进程角色：维护与门禁脚本。`node scripts/repository-policy.mjs --fix` 只做一件事——把 Git 跟踪的
 * 文本文件行尾归一为策略要求的形态（`.bat`/`.cmd`/`.ps1` 为 CRLF，其余 LF，与 `.gitattributes`
 * 一致）并就地写回；其他检查都是只读的，不改文件。命令挂在 `pnpm normalize-line-endings`
 * （`pnpm validate` 的第一步）。
 *
 * 守护的不变量：
 *   1. 行尾：全仓跟踪文件的裸 CR、以及「CRLF 文件里的裸 LF / LF 文件里的 CRLF」都算违规；
 *   2. `production_v1` 标记：标 `keep` 的 SKILL.md 必须出现在 `packages/skills/dist/library`，
 *      标 `source-only` 的必须不在；无标记按「会被构建包含」处理，不约束；
 *   3. `dist/library` 与 `library` 逐字节一致，防止构建产物被手工改过；
 *   4. 每个 SKILL.md 有 `---` 包起来的 frontmatter，且 `name` 与 `description` 非空；
 *   5. 语音输入只走标准录音接口加服务端识别，`apps/web/src` 不得出现浏览器内置语音识别接口标识
 *      （`speechApiViolations`，D-813）；扫描磁盘上的源码而不是 Git 索引，未暂存的新文件同样受约束。
 *
 * 被 `scripts/repository-policy.test.mjs` 按源码文本扫描：行尾检查会读本文件自身，本文件必须是 LF 行尾。`scripts/muvka.test.mjs` 也调用行尾归一。
 * 改判定口径要同时改测试。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Windows 脚本类扩展名，行尾必须是 CRLF；其余跟踪文件为 LF。 */
export const WINDOWS_LINE_ENDING_EXTENSIONS = new Set([".bat", ".cmd", ".ps1"]);

/**
 * 按内容判断是否二进制：含 NUL 字节即算。
 *
 * 不用扩展名判断，避免误判无扩展名的二进制；二进制文件跳过行尾检查与归一，防止把解码结果写回。
 */
export function isBinary(content) {
  return content.includes(0);
}

/**
 * 列出工作区里仍存在的 Git 跟踪文件，返回仓库相对路径。
 *
 * 用 `-z` 输出以避免路径中的特殊字符被引用；`git ls-files` 会包含已删除但未提交的条目，
 * 所以再过滤一次 `existsSync`，调用方拿到的都是能读的文件。
 */
export function trackedFiles({ rootDir = process.cwd() } = {}) {
  return execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf8" })
    .split("\0")
    .filter((path) => path && existsSync(resolve(rootDir, path)));
}

/** 该扩展名的文件期望的行尾形态；扩展名大小写不敏感，未列入的一律 LF。 */
export function expectedLineEnding(path) {
  return WINDOWS_LINE_ENDING_EXTENSIONS.has(extname(path).toLowerCase()) ? "CRLF" : "LF";
}

/**
 * 检查一个跟踪文件的行尾是否合规；无违规返回 `null`，有则返回带路径与期望形态的说明。
 *
 * 判据：任何文件出现裸 CR 都算违规；CRLF 文件里出现裸 LF、或 LF 文件里出现 CRLF 也算。
 * 正则用「前一个字符不是 CR 的 LF」区分裸 LF 与 CRLF，所以纯 CRLF 文件不会误报。
 * 二进制与空文件直接放行（空文件没有任何行尾）。
 */
export function lineEndingViolation(path, content) {
  if (isBinary(content)) return null;

  const expectsCrlf = expectedLineEnding(path) === "CRLF";
  const text = content.toString("utf8");
  const hasCrlf = text.includes("\r\n");
  const hasBareCr = /(?:^|[^\r])\r(?!\n)/.test(text);
  const hasBareLf = /(?:^|[^\r])\n/.test(text);

  if (hasBareCr || (expectsCrlf ? hasBareLf : hasCrlf)) {
    return `${path} (expected ${expectsCrlf ? "CRLF" : "LF"})`;
  }
  return null;
}

/**
 * 把一段文本的行尾改成该路径期望的形态。
 *
 * 先把 CRLF 与裸 CR 统一折成 LF，再按需全部转成 CRLF，因此是幂等的；不做别的字符改写。
 */
export function normalizeTextLineEndings(path, text) {
  const lf = text.replace(/\r\n|\r|\n/g, "\n");
  return expectedLineEnding(path) === "CRLF" ? lf.replace(/\n/g, "\r\n") : lf;
}

/**
 * 按行尾策略就地归一所有跟踪文本文件，返回被改写的路径列表（空数组 = 无需修改）。
 *
 * 只写内容确实变化的文件；二进制跳过。`trackedFiles` 可注入，测试用它在临时目录里验证
 * 不改无关文件；`rootDir` 同时用于列文件与解析绝对路径。
 */
export function normalizeTrackedTextFileLineEndings({
  rootDir = process.cwd(),
  trackedFiles: listTrackedFiles = () => trackedFiles({ rootDir }),
} = {}) {
  const changed = [];

  for (const path of listTrackedFiles()) {
    const absolutePath = resolve(rootDir, path);
    if (!existsSync(absolutePath)) continue;

    const content = readFileSync(absolutePath);
    if (isBinary(content)) continue;

    const text = content.toString("utf8");
    const normalized = normalizeTextLineEndings(path, text);
    if (normalized !== text) {
      writeFileSync(absolutePath, normalized, "utf8");
      changed.push(path);
    }
  }

  return changed;
}

/**
 * 递归找出目录下所有名为 `SKILL.md` 的文件，返回绝对路径。
 *
 * 目录不存在时返回空数组：调用方用「空数组」表达目录里没有技能，而不是抛错。
 */
function findSkillFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findSkillFiles(path));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      files.push(path);
    }
  }
  return files;
}

/**
 * 检查 `production_v1` 标记与 `dist/library` 的一致性。
 *
 * 规则：
 *   - 标 `keep` 的 SKILL.md 必须在 `dist/library` 里存在；
 *   - 标 `source-only` 的必须不在；
 *   - `dist/library` 里每个文件都要有对应的 `library` 源文件，否则视为有人直接改了产物。
 * 返回违规说明数组，空数组表示通过。`library` 目录不存在时视为不适用（没有技能库）；
 * `dist/library` 不存在时报一条「构建未跑」，因为此时无法判断是否漏了必须发布的技能。
 */
export function productionV1MarkerViolations({ rootDir = process.cwd() } = {}) {
  const violations = [];
  const libraryRoot = resolve(rootDir, "packages", "skills", "library");
  const distRoot = resolve(rootDir, "packages", "skills", "dist", "library");

  if (!existsSync(libraryRoot)) return violations;
  if (!existsSync(distRoot)) {
    violations.push("dist/library/ does not exist — build has not been run");
    return violations;
  }

  // 先按相对路径给 src 侧建表，再反查 dist 里每个文件是否有对应源文件。
  const distByRel = new Map();
  for (const df of findSkillFiles(distRoot)) {
    distByRel.set(relative(distRoot, df), df);
  }

  for (const lf of findSkillFiles(libraryRoot)) {
    const rel = relative(libraryRoot, lf);
    const content = readFileSync(lf, "utf8");
    const marker = content.match(/^# production_v1:\s*(\S+)/m)?.[1];

    if (marker === "keep") {
      if (!distByRel.has(rel)) {
        violations.push(`${lf}: marked production_v1:keep but absent from dist`);
      }
    } else if (marker === "source-only") {
      if (distByRel.has(rel)) {
        violations.push(`${lf}: marked production_v1:source-only but present in dist`);
      }
    }
    // 无标记时按默认行为（会被构建包含）处理，不加约束。
  }

  // dist 里有、library 里没有 = 产物被人直接改过或残留文件。
  const libByRel = new Map();
  for (const lf of findSkillFiles(libraryRoot)) {
    libByRel.set(relative(libraryRoot, lf), lf);
  }
  for (const [rel, df] of distByRel) {
    if (!libByRel.has(rel)) {
      violations.push(`${df}: present in dist but missing from library source`);
    }
  }

  return violations;
}

/**
 * 检查 `dist/library` 是否是 `library` 的干净副本：同名文件必须逐字节相同。
 *
 * dist 里有而 library 里没有的也记为违规（无源产物）。任一边目录不存在时返回空数组，
 * 把「目录都不存在」留给 `productionV1MarkerViolations` 报「构建未跑」。
 * 返回违规说明数组，空数组表示通过。
 */
export function distNotSourceEditedViolations({ rootDir = process.cwd() } = {}) {
  const violations = [];
  const libraryRoot = resolve(rootDir, "packages", "skills", "library");
  const distRoot = resolve(rootDir, "packages", "skills", "dist", "library");

  if (!existsSync(libraryRoot) || !existsSync(distRoot)) return violations;

  const libByRel = new Map();
  for (const lf of findSkillFiles(libraryRoot)) {
    libByRel.set(relative(libraryRoot, lf), lf);
  }

  for (const df of findSkillFiles(distRoot)) {
    const rel = relative(distRoot, df);
    const sourcePath = libByRel.get(rel);
    if (!sourcePath) {
      violations.push(`${df}: present in dist but no library source`);
      continue;
    }
    const distContent = readFileSync(df);
    const sourceContent = readFileSync(sourcePath);
    if (!distContent.equals(sourceContent)) {
      violations.push(`${df}: content differs from library source`);
    }
  }

  return violations;
}

/**
 * 检查 `library` 与 `dist/library` 里每个 SKILL.md 的 YAML frontmatter。
 *
 * 要求文件里存在 `---` 包起来的 frontmatter 块（找第一个块，块前允许有 `#` 注释行），
 * 且块内 `name:` 与 `description:` 都有非空值。返回违规说明数组，空数组表示通过；
 * 目录不存在时跳过。
 */
export function yamlFrontmatterViolations({ rootDir = process.cwd() } = {}) {
  const violations = [];
  const searchDirs = [
    resolve(rootDir, "packages", "skills", "library"),
    resolve(rootDir, "packages", "skills", "dist", "library"),
  ];

  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    for (const f of findSkillFiles(dir)) {
      const content = readFileSync(f, "utf8");
      // 只认第一个 `---` 块；块前允许有 `#` 注释行，所以不要求它从第 0 行开始。
      const fm = content.match(/(?:^|\n)(---\r?\n[\s\S]*?\r?\n---)/);
      if (!fm) {
        violations.push(`${f}: missing valid YAML frontmatter (--- delimiters)`);
        continue;
      }
      const body = fm[1];
      if (!/\bname:\s*\S/.test(body)) {
        violations.push(`${f}: frontmatter missing required 'name' field`);
      }
      if (!/\bdescription:\s*\S/.test(body)) {
        violations.push(`${f}: frontmatter missing required 'description' field`);
      }
    }
  }

  return violations;
}

/**
 * 浏览器内置语音识别接口标识：构造名、事件 / 结果类型，以及 webkit / moz / ms 前缀变体。
 * 区分大小写且要求标识符边界，所以界面文案里的普通词组「speech recognition」不会误报。
 */
const BROWSER_SPEECH_API = /(?<![A-Za-z0-9_])(?:webkit|moz|ms)?Speech(?:Recognition|Grammar)\w*/;

/** 扫描源码时只看这些扩展名；`node_modules` 与构建目录不进入。 */
const SPEECH_SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SPEECH_SCAN_SKIP_DIRS = new Set(["node_modules", ".next", "dist"]);

function* walkSourceFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SPEECH_SCAN_SKIP_DIRS.has(entry.name)) yield* walkSourceFiles(full);
    } else if (SPEECH_SCAN_EXTENSIONS.has(extname(entry.name))) {
      yield full;
    }
  }
}

/**
 * 检查 `apps/web/src` 是否引用浏览器内置语音识别接口。
 *
 * 命中即违规，说明格式为 `相对路径:行号: 命中文本`；返回空数组表示通过。
 */
export function speechApiViolations({ rootDir = process.cwd() } = {}) {
  const violations = [];
  const srcRoot = resolve(rootDir, "apps", "web", "src");
  for (const file of walkSourceFiles(srcRoot)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const hit = BROWSER_SPEECH_API.exec(line);
      if (hit) {
        const rel = relative(rootDir, file).split("\\").join("/");
        violations.push(`${rel}:${index + 1}: ${hit[0]}`);
      }
    });
  }
  return violations;
}

/**
 * CLI 入口：只接受 `--fix`，执行行尾归一并列出被改文件。
 *
 * 其他参数按用法错误退出 1（当前没有「只检查不修改」的模式）；没有文件被改时不打印。
 */
function main() {
  const [command] = process.argv.slice(2);
  if (command !== "--fix") {
    console.error("Usage: node scripts/repository-policy.mjs --fix");
    process.exitCode = 1;
    return;
  }

  const changed = normalizeTrackedTextFileLineEndings();
  if (changed.length) {
    console.log(`Normalized repository line endings: ${changed.length} file(s)`);
    for (const path of changed) console.log(path);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
