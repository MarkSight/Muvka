/**
 * 字体管线纯函数与 manifest 的结构守卫。
 *
 * 只读文件：不下载、不调用 Python；子集化本身的结果由 `pnpm fonts:build` 的体积表与
 * 后续的 `fontManifest.test.ts` 把关。守护的契约：manifest 字段齐全、output 唯一、
 * unicodeRange 语法可解析且拉丁码位不进 CJK 文件、码表数量精确（GB2312 一级 3755、常用汉字 2136）、
 * 字典字符集覆盖界面文案里的已知字。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PATHS,
  checkSizes,
  computeCharsets,
  extractNonAscii,
  inRanges,
  instancerArgs,
  parseCharsetText,
  parseUnicodeRange,
  renderLicenses,
  resolveSubset,
  sourceFileName,
  stripComments,
  validateManifest,
} from "./build-fonts.mjs";

const manifest = JSON.parse(readFileSync(PATHS.manifest, "utf8"));
const charsets = computeCharsets({
  dictionariesText: readFileSync(PATHS.dictionaries, "utf8"),
  glossaryText: readFileSync(PATHS.glossary, "utf8"),
  gb2312Text: readFileSync(PATHS.gb2312, "utf8"),
  joyoText: readFileSync(PATHS.joyo, "utf8"),
});
const cp = (ch) => ch.codePointAt(0);

test("manifest 通过结构校验", () => {
  assert.deepEqual(validateManifest(manifest), []);
});

test("manifest 覆盖设计约定的 13 份产物", () => {
  assert.deepEqual(manifest.fonts.map((r) => r.output).sort(), [
    "eb-garamond-medium.woff2",
    "eb-garamond-regular.woff2",
    "eb-garamond-semibold.woff2",
    "inter-ext.woff2",
    "inter-medium.woff2",
    "inter-regular.woff2",
    "inter-semibold.woff2",
    "jetbrains-mono-regular.woff2",
    "noto-sans-jp-medium.woff2",
    "noto-sans-jp-regular.woff2",
    "noto-sans-sc-medium.woff2",
    "noto-sans-sc-regular.woff2",
    "noto-serif-sc-regular.woff2",
  ]);
});

test("validateManifest 能发现重复 output、空授权与坏的 unicodeRange", () => {
  const bad = structuredClone(manifest);
  bad.fonts[1].output = bad.fonts[0].output;
  bad.fonts[2].source.license = "";
  bad.fonts[3].unicodeRange = "U+ZZ";
  bad.fonts[4].subset = ["nope"];
  const errors = validateManifest(bad).join("\n");
  assert.match(errors, /output 重复/);
  assert.match(errors, /license 为空/);
  assert.match(errors, /unicodeRange 语法错误/);
  assert.match(errors, /未知 subset/);
});

test("parseUnicodeRange 解析单点与区间，拒绝非法写法", () => {
  assert.deepEqual(parseUnicodeRange("U+0000-00FF, U+20AC"), [
    [0, 0xff],
    [0x20ac, 0x20ac],
  ]);
  assert.throws(() => parseUnicodeRange("U+00FF-0000"), /区间非法/);
  assert.throws(() => parseUnicodeRange("0000-00FF"), /语法错误/);
  assert.throws(() => parseUnicodeRange("U+110000"), /区间非法/);
  assert.throws(() => parseUnicodeRange(""), /为空/);
});

test("码表数量精确：GB2312 一级 3755 字，常用汉字 2136 字", () => {
  assert.equal(parseCharsetText(readFileSync(PATHS.gb2312, "utf8")).size, 3755);
  assert.equal(parseCharsetText(readFileSync(PATHS.joyo, "utf8")).size, 2136);
});

test("dictionary 集合包含已知的中日文字", () => {
  for (const ch of "项目プロジェクト") assert.ok(charsets.dictionary.has(cp(ch)), ch);
  for (const c of charsets.dictionary) assert.ok(c > 0x7f, "dictionary 只含非 ASCII");
});

test("latin 与 CJK 集合互不含对方的码位", () => {
  assert.ok(
    charsets.latin.has(cp("A")) && charsets.latin.has(0x20ac) && charsets.latin.has(0x2122),
  );
  for (const c of charsets.latin) assert.ok(c < 0x3000, `latin 含 CJK 码位 ${c.toString(16)}`);
  for (const name of ["sc-common", "jp-common", "cjk-punct"]) {
    for (const c of charsets[name]) assert.ok(c > 0x7f, `${name} 含 ASCII`);
    assert.ok(!charsets[name].has(cp("A")), `${name} 含拉丁字母`);
  }
});

test("jp-common 含假名与半角片假名，sc-common 含常用字", () => {
  for (const ch of "あアん゛ヲ") assert.ok(charsets["jp-common"].has(cp(ch)), ch);
  assert.ok(charsets["jp-common"].has(0xff66) && charsets["jp-common"].has(0xff9f));
  assert.ok(charsets["jp-common"].has(cp("腕")));
  assert.ok(charsets["sc-common"].has(cp("的")) && charsets["sc-common"].has(cp("啊")));
});

test("思源宋体子集 = sc-common + jp-common + dictionary + cjk-punct", () => {
  const serif = manifest.fonts.find((r) => r.output === "noto-serif-sc-regular.woff2");
  assert.deepEqual(serif.subset, ["sc-common", "jp-common", "dictionary", "cjk-punct"]);
  const cps = resolveSubset(serif.subset, charsets);
  assert.ok(cps.includes(cp("项")) && cps.includes(0x3002) && cps.includes(0xff01));
  assert.ok(cps.includes(cp("を")) && cps.includes(cp("語")));
  assert.throws(() => resolveSubset(["nope"], charsets), /未知字符集/);
});

test("拉丁码位不落在任何 CJK 文件的 unicodeRange 内，假名只指向 JP 与思源宋体文件", () => {
  const cjk = manifest.fonts.filter((r) => /^noto-/.test(r.output));
  assert.ok(cjk.length > 0);
  for (const rec of cjk) {
    const ranges = parseUnicodeRange(rec.unicodeRange);
    for (const probe of [cp("A"), 0xe9, 0x20ac]) assert.ok(!inRanges(probe, ranges), rec.output);
    assert.ok(inRanges(0x4e00, ranges) && inRanges(0x9fff, ranges), rec.output);
    // 思源宋体是展示字族的 CJK 侧，日文标题的假名也要落到它（设计 §0.2）
    const isJp = rec.output.startsWith("noto-sans-jp") || rec.output.startsWith("noto-serif-sc");
    assert.equal(inRanges(cp("あ"), ranges), isJp, `${rec.output} 假名归属`);
    assert.equal(inRanges(cp("ア"), ranges), isJp, `${rec.output} 片假名归属`);
  }
});

test("拉丁文件的 unicodeRange 覆盖 latin 集合，且不含 CJK", () => {
  for (const rec of manifest.fonts.filter((r) => r.subset.join() === "latin")) {
    const ranges = parseUnicodeRange(rec.unicodeRange);
    for (const c of charsets.latin) assert.ok(inRanges(c, ranges), `${rec.output} 缺 ${c}`);
    assert.ok(!inRanges(0x4e00, ranges));
  }
});

test("stripComments 去掉注释但保留字符串里的 //", () => {
  const src = "// 注释字\nconst a = \"http://x 项\"; /* 块注释 */ const b = '目';";
  const text = [...extractNonAscii(src)].map((c) => String.fromCodePoint(c)).join("");
  assert.equal(text, "项目");
  assert.ok(!stripComments(src).includes("注释"));
});

test("checkSizes 按单文件与总量上限报错", () => {
  const limits = { maxFileBytes: 100, maxTotalBytes: 150 };
  assert.deepEqual(checkSizes({ a: 100, b: 50 }, limits), []);
  assert.match(checkSizes({ a: 101 }, limits).join(), /单文件上限/);
  assert.match(checkSizes({ a: 100, b: 60 }, limits).join(), /总量上限/);
});

test("manifest 的 limits 与设计一致（单文件 1.2MB、总计 5MB）", () => {
  assert.ok(manifest.limits.maxFileBytes <= 1_258_291);
  assert.ok(manifest.limits.maxTotalBytes <= 5 * 1024 * 1024);
});

test("renderLicenses 含授权名与每个文件名，且同输入同输出", () => {
  const text = renderLicenses(manifest);
  assert.match(text, /SIL Open Font License/);
  for (const rec of manifest.fonts) assert.ok(text.includes(rec.output), rec.output);
  assert.equal(renderLicenses(manifest), text);
  assert.ok(!text.includes("\r"));
});

test("sourceFileName 与 instancerArgs", () => {
  assert.equal(sourceFileName("https://h/ofl/x/EBGaramond%5Bwght%5D.ttf"), "EBGaramond[wght].ttf");
  assert.deepEqual(instancerArgs({ wght: 500, opsz: 14 }), ["wght=500", "opsz=14"]);
});
