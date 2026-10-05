/**
 * 字体构建管线：按 `scripts/fonts/manifest.json` 下载开源字体、定字重、子集化并写入
 * `apps/web/public/fonts/`，同时生成授权清单 `LICENSES.md` 并检查体积上限。
 *
 * 只在改 manifest 或字符集时手动运行（`pnpm fonts:build`），不接入 `pnpm validate`；产物入库。
 * 依赖系统 Python 3 与 `pip install fonttools brotli`（定字重用 `fontTools.varLib.instancer`，
 * 子集用 `fontTools.subset`），不引入 npm 依赖。
 *
 * 边界：本文件导出的纯函数（字符集计算、manifest 校验、unicode-range 解析、体积检查）不碰网络、
 * 文件系统与 Python，供 `build-fonts.test.mjs` 直接调用；下载与外部命令只在 `main` 里发生，
 * 且只有直接执行本文件时才会运行，`import` 不会触发下载。
 * 失败语义：sha256 与 manifest 不一致、任一文件超过单文件上限、总计超过总量上限都以非 0 退出。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

export const PATHS = {
  manifest: join(here, "manifest.json"),
  gb2312: join(here, "charsets", "gb2312-level1.txt"),
  joyo: join(here, "charsets", "joyo-kanji.txt"),
  dictionaries: join(repoRoot, "apps", "web", "src", "lib", "i18n", "dictionaries.ts"),
  glossary: join(repoRoot, "apps", "web", "src", "lib", "i18n", "glossary.json"),
  cache: join(repoRoot, ".tmp", "fonts-src"),
  out: join(repoRoot, "apps", "web", "public", "fonts"),
};

/** 子集可引用的命名集合；manifest 的 `subset` 只能写这里的名字。 */
export const SUBSET_NAMES = [
  "latin",
  "latin-ext",
  "sc-common",
  "jp-common",
  "dictionary",
  "cjk-punct",
];

/** 区间写法 `[起, 止]`，闭区间，码位十进制。 */
const LATIN_RANGES = [
  [0x0000, 0x00ff],
  [0x2000, 0x206f],
  [0x20ac, 0x20ac],
  [0x2122, 0x2122],
];
// 与旧 `globals.css` 中 inter-ext 的 unicode-range 一致：只补带音标的拉丁，不含希腊、西里尔。
const LATIN_EXT_RANGES = [
  [0x0100, 0x02ba],
  [0x02bd, 0x02ff],
  [0x0300, 0x036f],
  [0x1e00, 0x1eff],
];
const CJK_PUNCT_RANGES = [
  [0x3000, 0x303f],
  [0xff00, 0xffef],
];
// 平假名 + 片假名，再加半角片假名。
const KANA_RANGES = [
  [0x3040, 0x30ff],
  [0xff66, 0xff9f],
];

/** 把区间列表展开为码位集合。 */
function expandRanges(ranges) {
  const set = new Set();
  for (const [lo, hi] of ranges) {
    for (let cp = lo; cp <= hi; cp++) set.add(cp);
  }
  return set;
}

/** 字符串里的全部码位（按码位而非 UTF-16 单元遍历，避免把代理对拆开）。 */
export function codePointsOf(text) {
  const set = new Set();
  for (const ch of text) set.add(ch.codePointAt(0));
  return set;
}

/** 读取码表文件（只含汉字，换行与空白无意义），返回码位集合。 */
export function parseCharsetText(text) {
  return codePointsOf(text.replace(/\s+/g, ""));
}

/**
 * 去掉 TS / JSON 源码里的注释，保留字符串字面量原样。
 *
 * 为什么要去：注释里的中文不会渲染到界面，不应进入子集；而字符串里的 `//`（如 URL）不能当注释。
 * 简化假定：不处理模板字符串里 `${}` 嵌套的引号，字典文件里没有这种写法。
 */
export function stripComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        if (source[j] === "\\") j++;
        j++;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** 字典类文本里的全部非 ASCII 码位（先去注释）。 */
export function extractNonAscii(source) {
  const set = new Set();
  for (const ch of stripComments(source)) {
    const cp = ch.codePointAt(0);
    if (cp > 0x7f) set.add(cp);
  }
  return set;
}

function union(...sets) {
  const out = new Set();
  for (const s of sets) for (const v of s) out.add(v);
  return out;
}

/**
 * 计算全部命名集合。
 *
 * `dictionary` 取字典与术语表的全部非 ASCII 字符，保证界面文案里每个字都在子集内；
 * `sc-common` 是 GB2312 一级 3755 字，`jp-common` 是常用汉字 2136 字加假名块；
 * 拉丁码位不进 CJK 集合（`sc-common` / `jp-common` 里没有 ASCII）。
 */
export function computeCharsets({ dictionariesText, glossaryText, gb2312Text, joyoText }) {
  return {
    latin: expandRanges(LATIN_RANGES),
    "latin-ext": expandRanges(LATIN_EXT_RANGES),
    "sc-common": parseCharsetText(gb2312Text),
    "jp-common": union(parseCharsetText(joyoText), expandRanges(KANA_RANGES)),
    dictionary: union(extractNonAscii(dictionariesText), extractNonAscii(glossaryText)),
    "cjk-punct": expandRanges(CJK_PUNCT_RANGES),
  };
}

/** 若干命名集合的并集，升序码位数组。未知名字抛错。 */
export function resolveSubset(names, charsets) {
  const sets = names.map((name) => {
    const set = charsets[name];
    if (!set) throw new Error(`未知字符集：${name}`);
    return set;
  });
  return [...union(...sets)].sort((a, b) => a - b);
}

const RANGE_TOKEN = /^U\+([0-9A-Fa-f]{1,6})(?:-([0-9A-Fa-f]{1,6}))?$/;

/**
 * 解析 `unicode-range` 值（`U+0000-00FF, U+20AC`），返回 `[[lo, hi], ...]`。
 * 语法不对、起点大于终点、超过 U+10FFFF 都抛错；不支持通配符 `?`。
 */
export function parseUnicodeRange(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("unicodeRange 为空");
  }
  return value.split(",").map((raw) => {
    const token = raw.trim();
    const match = RANGE_TOKEN.exec(token);
    if (!match) throw new Error(`unicodeRange 语法错误：${token}`);
    const lo = Number.parseInt(match[1], 16);
    const hi = match[2] === undefined ? lo : Number.parseInt(match[2], 16);
    if (lo > hi || hi > 0x10ffff) throw new Error(`unicodeRange 区间非法：${token}`);
    return [lo, hi];
  });
}

/** 码位是否落在 `parseUnicodeRange` 的结果里。 */
export function inRanges(cp, ranges) {
  return ranges.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/** 校验 manifest 结构，返回错误信息数组（空数组表示通过）。 */
export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") return ["manifest 不是对象"];
  const limits = manifest.limits ?? {};
  for (const key of ["maxFileBytes", "maxTotalBytes"]) {
    if (!Number.isInteger(limits[key]) || limits[key] <= 0)
      errors.push(`limits.${key} 必须是正整数`);
  }
  if (!Array.isArray(manifest.fonts) || manifest.fonts.length === 0) {
    errors.push("fonts 必须是非空数组");
    return errors;
  }
  const seen = new Set();
  manifest.fonts.forEach((rec, index) => {
    const tag = rec?.output ?? `fonts[${index}]`;
    if (typeof rec?.output !== "string" || !/^[a-z0-9-]+\.woff2$/.test(rec.output)) {
      errors.push(`${tag}: output 必须是小写 kebab-case 的 .woff2 文件名`);
    } else if (seen.has(rec.output)) {
      errors.push(`${tag}: output 重复`);
    } else {
      seen.add(rec.output);
    }
    if (typeof rec?.family !== "string" || !rec.family) errors.push(`${tag}: family 缺失`);
    if (!Number.isInteger(rec?.weight) || rec.weight < 100 || rec.weight > 900) {
      errors.push(`${tag}: weight 必须是 100–900 的整数（单值）`);
    }
    const source = rec?.source ?? {};
    if (!/^https:\/\//.test(source.url ?? "")) errors.push(`${tag}: source.url 必须是 https 地址`);
    if (typeof source.license !== "string" || !source.license.trim()) {
      errors.push(`${tag}: source.license 为空`);
    }
    if (!/^https:\/\//.test(source.licenseUrl ?? "")) errors.push(`${tag}: source.licenseUrl 缺失`);
    if (typeof source.version !== "string" || !source.version)
      errors.push(`${tag}: source.version 缺失`);
    // 空串表示尚未首次构建；首次构建会写入，之后必须是 64 位十六进制。
    if (source.sha256 !== "" && !/^[0-9a-f]{64}$/.test(source.sha256 ?? "")) {
      errors.push(`${tag}: source.sha256 必须为空（首次构建前）或 64 位小写十六进制`);
    }
    const instance = rec?.instance;
    if (!instance || typeof instance !== "object" || typeof instance.wght !== "number") {
      errors.push(`${tag}: instance 必须至少包含数值 wght`);
    } else if (instance.wght !== rec.weight) {
      errors.push(`${tag}: instance.wght 必须等于 weight`);
    }
    if (!Array.isArray(rec?.subset) || rec.subset.length === 0) {
      errors.push(`${tag}: subset 必须是非空数组`);
    } else {
      for (const name of rec.subset) {
        if (!SUBSET_NAMES.includes(name)) errors.push(`${tag}: 未知 subset「${name}」`);
      }
    }
    try {
      parseUnicodeRange(rec?.unicodeRange);
    } catch (error) {
      errors.push(`${tag}: ${error.message}`);
    }
  });
  return errors;
}

/** 体积检查：`sizes` 是 `{ output: 字节数 }`，返回错误信息数组。 */
export function checkSizes(sizes, limits) {
  const errors = [];
  let total = 0;
  for (const [output, bytes] of Object.entries(sizes)) {
    total += bytes;
    if (bytes > limits.maxFileBytes) {
      errors.push(`${output} 体积 ${bytes} 字节，超过单文件上限 ${limits.maxFileBytes}`);
    }
  }
  if (total > limits.maxTotalBytes) {
    errors.push(`总计 ${total} 字节，超过总量上限 ${limits.maxTotalBytes}`);
  }
  return errors;
}

/** 体积表文本：每份一行，末行总计。 */
export function formatSizeTable(sizes) {
  const rows = Object.entries(sizes);
  const width = Math.max(...rows.map(([name]) => name.length), 5);
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`.padStart(11);
  const lines = rows.map(([name, bytes]) => `${name.padEnd(width)}  ${kb(bytes)}  ${bytes}`);
  const total = rows.reduce((sum, [, bytes]) => sum + bytes, 0);
  lines.push(`${"总计".padEnd(width - 1)}  ${kb(total)}  ${total}`);
  return lines.join("\n");
}

/** 生成 `LICENSES.md`；内容只依赖 manifest，同一 manifest 必得同一输出。 */
export function renderLicenses(manifest) {
  const lines = [
    "# 字体来源与授权",
    "",
    "本目录的 woff2 由 `scripts/fonts/build-fonts.mjs`（`pnpm fonts:build`）按",
    "`scripts/fonts/manifest.json` 生成，请勿手改。每个文件都是上游字体的子集化实例，",
    "授权为 SIL Open Font License 1.1（SIL Open Font License），允许嵌入、再分发与子集化，",
    "不得单独出售字体本身，修改版不得使用保留字体名。",
    "",
  ];
  const groups = new Map();
  for (const rec of manifest.fonts) {
    const list = groups.get(rec.family) ?? [];
    list.push(rec);
    groups.set(rec.family, list);
  }
  for (const [family, recs] of groups) {
    const first = recs[0].source;
    lines.push(`## ${family}`, "");
    lines.push(`- 授权：${first.license}（SIL Open Font License），原文：${first.licenseUrl}`);
    lines.push(`- 上游版本：${first.version}`);
    lines.push(`- 来源：${first.url}`);
    lines.push(`- 来源 sha256：${first.sha256 || "未记录"}`);
    lines.push("");
    lines.push("| 文件 | 字重 | 子集 |", "| --- | --- | --- |");
    for (const rec of recs) {
      lines.push(`| \`${rec.output}\` | ${rec.weight} | ${rec.subset.join(" + ")} |`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** 下载文件名：取 URL 末段并解码（`EBGaramond%5Bwght%5D.ttf` → `EBGaramond[wght].ttf`）。 */
export function sourceFileName(url) {
  return decodeURIComponent(basename(new URL(url).pathname));
}

/** `fontTools.varLib.instancer` 的轴参数，如 `["wght=500", "opsz=14"]`。 */
export function instancerArgs(instance) {
  return Object.entries(instance).map(([axis, value]) => `${axis}=${value}`);
}

function sha256Of(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function ensureSource(url, expectedSha) {
  const file = join(PATHS.cache, sourceFileName(url));
  if (existsSync(file) && (!expectedSha || sha256Of(readFileSync(file)) === expectedSha)) {
    return { file, sha: sha256Of(readFileSync(file)) };
  }
  console.log(`下载 ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载失败 ${response.status}：${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  mkdirSync(PATHS.cache, { recursive: true });
  writeFileSync(file, buffer);
  return { file, sha: sha256Of(buffer) };
}

/** 找到可用的 Python 3 解释器；可用 `FONT_PYTHON` 环境变量指定。 */
function findPython() {
  const candidates = process.env.FONT_PYTHON
    ? [[process.env.FONT_PYTHON]]
    : [["python"], ["python3"], ["py", "-3"]];
  for (const [cmd, ...pre] of candidates) {
    const probe = spawnSync(cmd, [...pre, "-c", "import fontTools, brotli"], { encoding: "utf8" });
    if (probe.status === 0) return [cmd, ...pre];
  }
  throw new Error(
    "找不到装有 fonttools 与 brotli 的 Python 3；请先运行 `pip install fonttools brotli`",
  );
}

function runPython(python, args) {
  const [cmd, ...pre] = python;
  const result = spawnSync(cmd, [...pre, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) {
    throw new Error(`Python 命令失败：${args.slice(0, 3).join(" ")}\n${result.stderr}`);
  }
}

function writeIfChanged(file, text) {
  if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeFileSync(file, text);
}

export async function main() {
  const manifest = JSON.parse(readFileSync(PATHS.manifest, "utf8"));
  const manifestErrors = validateManifest(manifest);
  if (manifestErrors.length > 0) {
    console.error(`manifest 校验失败：\n${manifestErrors.join("\n")}`);
    return 1;
  }

  const charsets = computeCharsets({
    dictionariesText: readFileSync(PATHS.dictionaries, "utf8"),
    glossaryText: readFileSync(PATHS.glossary, "utf8"),
    gb2312Text: readFileSync(PATHS.gb2312, "utf8"),
    joyoText: readFileSync(PATHS.joyo, "utf8"),
  });

  const python = findPython();
  mkdirSync(PATHS.out, { recursive: true });
  const work = join(PATHS.cache, "work");
  mkdirSync(work, { recursive: true });

  // 同一 URL 只下载与校验一次；首次构建（sha256 为空）把实际值写回 manifest。
  const sources = new Map();
  let manifestChanged = false;
  for (const rec of manifest.fonts) {
    if (!sources.has(rec.source.url)) {
      sources.set(rec.source.url, await ensureSource(rec.source.url, rec.source.sha256));
    }
    const { sha } = sources.get(rec.source.url);
    if (rec.source.sha256 === "") {
      rec.source.sha256 = sha;
      manifestChanged = true;
    } else if (rec.source.sha256 !== sha) {
      console.error(
        `sha256 不一致：${rec.output}\n  manifest ${rec.source.sha256}\n  实际     ${sha}`,
      );
      return 1;
    }
  }
  if (manifestChanged) {
    writeFileSync(PATHS.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log("已把来源 sha256 写入 manifest");
  }

  const sizes = {};
  for (const rec of manifest.fonts) {
    const { file } = sources.get(rec.source.url);
    const stem = rec.output.replace(/\.woff2$/, "");
    const instanced = join(work, `${stem}.ttf`);
    const unicodesFile = join(work, `${stem}.unicodes.txt`);
    const unicodes = resolveSubset(rec.subset, charsets).map(
      (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
    );
    // 码位表走文件：CJK 子集有数千个码位，直接放命令行会超过 Windows 的长度上限。
    writeFileSync(unicodesFile, `${unicodes.join("\n")}\n`);
    console.log(`构建 ${rec.output}（${unicodes.length} 个码位）`);
    runPython(python, [
      "-m",
      "fontTools.varLib.instancer",
      file,
      ...instancerArgs(rec.instance),
      "--output",
      instanced,
    ]);
    runPython(python, [
      "-m",
      "fontTools.subset",
      instanced,
      `--unicodes-file=${unicodesFile}`,
      "--flavor=woff2",
      "--layout-features=*",
      "--name-IDs=*",
      `--output-file=${join(PATHS.out, rec.output)}`,
    ]);
    sizes[rec.output] = statSync(join(PATHS.out, rec.output)).size;
  }

  writeIfChanged(join(PATHS.out, "LICENSES.md"), renderLicenses(manifest));
  console.log(formatSizeTable(sizes));
  const sizeErrors = checkSizes(sizes, manifest.limits);
  if (sizeErrors.length > 0) {
    console.error(`体积超限：\n${sizeErrors.join("\n")}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
