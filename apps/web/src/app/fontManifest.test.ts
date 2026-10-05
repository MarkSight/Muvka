/**
 * 字体清单守卫（设计 D-047、`docs/design-rules/DESIGN.md` §13.1）：`scripts/fonts/manifest.json` 是
 * 字体文件的唯一来源登记，本测试断言 `apps/web/public/fonts/` 与它逐项对齐。
 *
 * 守护的契约：每条 output 都真实存在；单文件与总计体积不超上限（上限本身也不得被放宽）；每条都有
 * 授权名称并写进 `LICENSES.md`；目录里没有 manifest 之外的字体文件（防止偷放未登记授权的字体）。
 * 为什么用文件系统断言：字体是构建期产物，体积与授权只能在文件层面核对，不走运行时代码路径。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(APP_DIR, "../../../../scripts/fonts/manifest.json");
const FONTS_DIR = join(APP_DIR, "../../public/fonts");

/** 设计规定的硬上限：manifest.limits 只能等于或低于它，不得放宽。 */
const HARD_MAX_FILE_BYTES = 1_200_000;
const HARD_MAX_TOTAL_BYTES = 5_000_000;
const FONT_EXTENSIONS = /\.(?:woff2|woff|ttf|otf)$/i;

interface Manifest {
  limits?: { maxFileBytes?: number; maxTotalBytes?: number };
  fonts: { output: string; source: { license?: string } }[];
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
const outputs = manifest.fonts.map((f) => f.output);
const maxFileBytes = manifest.limits?.maxFileBytes ?? HARD_MAX_FILE_BYTES;
const maxTotalBytes = manifest.limits?.maxTotalBytes ?? HARD_MAX_TOTAL_BYTES;

describe("font manifest vs apps/web/public/fonts", () => {
  it("does not loosen the size limits beyond the design caps", () => {
    expect(maxFileBytes).toBeLessThanOrEqual(HARD_MAX_FILE_BYTES);
    expect(maxTotalBytes).toBeLessThanOrEqual(HARD_MAX_TOTAL_BYTES);
  });

  it("has every manifest output on disk", () => {
    expect(outputs.length).toBeGreaterThan(0);
    const missing = outputs.filter((name) => !existsSync(join(FONTS_DIR, name)));
    expect(missing).toEqual([]);
  });

  it("keeps each file and the total within the size limits", () => {
    const sizes = outputs.map((name) => ({ name, size: statSync(join(FONTS_DIR, name)).size }));
    expect(sizes.filter((s) => s.size > maxFileBytes)).toEqual([]);
    const total = sizes.reduce((sum, s) => sum + s.size, 0);
    expect(total).toBeLessThanOrEqual(maxTotalBytes);
  });

  it("declares a non-empty license for every font", () => {
    const unlicensed = manifest.fonts
      .filter((f) => !f.source.license || f.source.license.trim() === "")
      .map((f) => f.output);
    expect(unlicensed).toEqual([]);
  });

  it("lists every output file name in LICENSES.md", () => {
    const licenses = readFileSync(join(FONTS_DIR, "LICENSES.md"), "utf8");
    expect(outputs.filter((name) => !licenses.includes(name))).toEqual([]);
  });

  it("has no font files in public/fonts beyond the manifest", () => {
    const known = new Set(outputs);
    const stray = readdirSync(FONTS_DIR).filter(
      (name) => FONT_EXTENSIONS.test(name) && !known.has(name),
    );
    expect(stray).toEqual([]);
  });
});
