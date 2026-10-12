/**
 * 内置程序化音效配方（D-412）：配方是纯数据，字节在用户机器上由 ffmpeg 渲染，仓库不提交音频。
 *
 * 命名分支：
 *   B-411-coverage    配方覆盖 D-411 需求清单全部类别（含 U-S2 的有机拟音近似）
 *   B-412-args        每条配方编得出确定的参数数组：无残留占位符、48 kHz、pcm_s16le、可循环者带接缝交叉淡化
 *   B-412-render      有 ffmpeg 时渲染全部配方并规范化：时长、层电平、真峰值 ≤ -1.0 dBTP、非静音、
 *                     有机拟音非单频蜂鸣、可循环者接缝连续（同时是「补充生成素材技术合格」的证据）
 * 期望值来自设计稿 D-414：ambient 参考 -28 LUFS、music -20 LUFS、sfx 峰值 -6 dBFS，真峰值 ≤ -1.0 dBTP；
 * ambient ≥ 20 s 且可循环；sfx 0.1～8 s；music 30～180 s（hook_sting 为 2～4 s 的集尾重音，是 D-419 点名的例外）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUILTIN_SOUND_RECIPES, LOOP_CROSSFADE_MS, buildBuiltinSoundArgs } from "./builtinRecipes";
import { DEFAULT_SOUND_ASSET_QA_THRESHOLDS, judgeSoundAsset } from "./soundAssetQa";
import { measureSoundFile } from "./soundMeasure";
import { buildNormalizeFfmpegArgs, computeNormalizeGainDb } from "./soundNormalize";

const REQUIRED_CATEGORIES = [
  "amb.room_tone",
  "amb.construction_piling",
  "amb.fan_hum",
  "amb.hvac_aircon",
  "amb.fluorescent_hum",
  "sfx.phone_ui",
  "amb.city_traffic",
  "amb.rain_thunder",
  "amb.wind",
  "sfx.keyboard_mouse",
  "sfx.footsteps",
  "amb.elevator",
  "amb.car_interior",
  "sfx.paper",
  "sfx.door",
  "sfx.chair_furniture",
  "sfx.pen_marker",
  "sfx.cup_bottle",
  "sfx.cloth_zip",
  "sfx.body_breath",
  "amb.crowd_press",
  "music.tension_low",
  "music.suspense",
  "music.cold_calm",
  "music.resolve",
  "music.release",
  "music.hook_sting",
];

const byCategory = (category: string) =>
  BUILTIN_SOUND_RECIPES.filter((recipe) => recipe.category === category);

describe("B-411-coverage", () => {
  it("覆盖设计稿 D-411 全部类别", () => {
    for (const category of REQUIRED_CATEGORIES) {
      expect(byCategory(category).length, category).toBeGreaterThan(0);
    }
  });

  it("房间底噪 6 种、手机提示 ≥7 种、脚步 ≥4 种", () => {
    expect(byCategory("amb.room_tone")).toHaveLength(6);
    expect(byCategory("sfx.phone_ui").length).toBeGreaterThanOrEqual(7);
    expect(byCategory("sfx.footsteps").length).toBeGreaterThanOrEqual(4);
  });

  it("id 唯一、版本为正整数、层与时长符合 D-414 约束", () => {
    const ids = BUILTIN_SOUND_RECIPES.map((recipe) => recipe.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const recipe of BUILTIN_SOUND_RECIPES) {
      expect(Number.isInteger(recipe.version) && recipe.version >= 1, recipe.id).toBe(true);
      expect(recipe.sampleRateHz).toBe(48000);
      expect(recipe.titleKey, recipe.id).toMatch(/^soundRecipe\./);
      if (recipe.layer === "ambient") {
        expect(recipe.durationMs, recipe.id).toBeGreaterThanOrEqual(20_000);
        expect(recipe.loopable, recipe.id).toBe(true);
      } else if (recipe.layer === "sfx") {
        expect(recipe.durationMs, recipe.id).toBeGreaterThanOrEqual(100);
        expect(recipe.durationMs, recipe.id).toBeLessThanOrEqual(8000);
      } else if (recipe.category === "music.hook_sting") {
        expect(recipe.durationMs).toBeGreaterThanOrEqual(2000);
        expect(recipe.durationMs).toBeLessThanOrEqual(4000);
      } else {
        expect(recipe.durationMs, recipe.id).toBeGreaterThanOrEqual(30_000);
        expect(recipe.durationMs, recipe.id).toBeLessThanOrEqual(180_000);
      }
    }
  });
});

describe("B-412-args", () => {
  it("参数数组确定、无残留占位符、输出规格固定", () => {
    for (const recipe of BUILTIN_SOUND_RECIPES) {
      const first = buildBuiltinSoundArgs(recipe, "out.wav");
      const again = buildBuiltinSoundArgs(recipe, "out.wav");
      expect(first, recipe.id).toEqual(again);
      const joined = first.join(" ");
      expect(joined, recipe.id).not.toContain("{");
      expect(first[first.length - 1]).toBe("out.wav");
      expect(first).toEqual(expect.arrayContaining(["-ar", "48000", "-c:a", "pcm_s16le"]));
      expect(first).toEqual(expect.arrayContaining(["-ac", String(recipe.channels)]));
    }
  });

  it("可循环配方在滤镜末端做接缝交叉淡化并裁到配方时长", () => {
    const recipe = BUILTIN_SOUND_RECIPES.find((r) => r.loopable);
    if (!recipe) throw new Error("no loopable recipe");
    const filter = buildBuiltinSoundArgs(recipe, "o.wav").join(" ");
    const xfade = (LOOP_CROSSFADE_MS / 1000).toFixed(3);
    expect(filter).toContain(`afade=t=in:st=0:d=${xfade}`);
    expect(filter).toContain(`afade=t=out:st=0:d=${xfade}`);
    expect(filter).toContain("amix=inputs=2:normalize=0:duration=longest");
  });

  it("非循环配方不做接缝处理", () => {
    const recipe = BUILTIN_SOUND_RECIPES.find((r) => !r.loopable);
    if (!recipe) throw new Error("no one-shot recipe");
    expect(buildBuiltinSoundArgs(recipe, "o.wav").join(" ")).not.toContain(
      "afade=t=out:st=0:d=1.500",
    );
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "sound-recipes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasFfmpeg())("B-412-render（真实 ffmpeg 渲染全部配方）", () => {
  it.each(BUILTIN_SOUND_RECIPES.map((recipe) => [recipe.id, recipe] as const))(
    "%s",
    async (_id, recipe) => {
      const raw = join(dir, `${recipe.id}.raw.wav`);
      const norm = join(dir, `${recipe.id}.wav`);
      execFileSync("ffmpeg", [
        "-hide_banner",
        "-v",
        "error",
        ...buildBuiltinSoundArgs(recipe, raw),
      ]);
      const before = await measureSoundFile(raw);
      expect(Math.abs(before.durationMs - recipe.durationMs), "duration").toBeLessThanOrEqual(20);
      expect(before.channels).toBe(recipe.channels);
      expect(before.rmsDb, "silent").toBeGreaterThan(-70);

      const gain = computeNormalizeGainDb(recipe.layer, before);
      execFileSync("ffmpeg", [
        "-hide_banner",
        "-v",
        "error",
        ...buildNormalizeFfmpegArgs(raw, norm, gain),
      ]);
      const m = await measureSoundFile(norm, { loop: recipe.loopable });

      // 入库校验判定函数（soundAssetQa）也必须放行；集尾重音 2～4 s 是 D-419 点名的时长例外，其余判定照常
      const qa = judgeSoundAsset({
        layer: recipe.layer,
        loopable: recipe.loopable,
        category: recipe.category,
        measurement: m,
      });
      expect(qa.codes, "soundAssetQa").toEqual([]);
      expect(m.truePeakDb, "true peak").toBeLessThanOrEqual(-1.0);
      expect(m.clippedSamples).toBe(0);
      expect(Math.abs(m.dcOffset)).toBeLessThan(0.01);
      if (recipe.layer === "ambient") expect(m.integratedLufs ?? -99).toBeGreaterThan(-29.5);
      if (recipe.layer === "ambient") expect(m.integratedLufs ?? 0).toBeLessThan(-26.5);
      if (recipe.layer === "music" && recipe.category !== "music.hook_sting") {
        expect(m.integratedLufs ?? -99).toBeGreaterThan(-21.5);
        expect(m.integratedLufs ?? 0).toBeLessThan(-18.5);
      }
      if (recipe.layer === "sfx") {
        expect(m.samplePeakDb).toBeGreaterThan(-6.6);
        expect(m.samplePeakDb).toBeLessThan(-5.4);
        expect(m.leadingSilenceMs, "sfx lead").toBeLessThanOrEqual(30);
      }
      if (recipe.fidelity === "approx") {
        expect(m.spectralSpreadHz, "not a single-tone beep").toBeGreaterThan(150);
      }
      if (recipe.loopable) {
        expect(m.loop?.rmsDiffDb ?? 99, "loop rms").toBeLessThanOrEqual(2);
        expect(m.loop?.centroidDiffRatio ?? 1, "loop centroid").toBeLessThanOrEqual(0.15);
        expect(m.loop?.seamPeakJumpDb ?? 99, "loop seam").toBeLessThanOrEqual(1.5);
      }
    },
    60_000,
  );
});

function lowBandRmsDb(file: string, startSec: number, lengthSec: number): number {
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      `atrim=start=${startSec}:duration=${lengthSec},lowpass=f=180,astats=metadata=0`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const overall = result.stderr.slice(result.stderr.lastIndexOf("Overall"));
  const rms = /RMS level dB:\s+(-?[\d.]+)/.exec(overall)?.[1];
  if (rms === undefined) throw new Error("astats_unparsed");
  return Number(rms);
}

describe.skipIf(!hasFfmpeg())("B-412-render 补充断言", () => {
  it("同一配方两次渲染逐字节一致（同一 ffmpeg 构建下可复现）", () => {
    const recipe = BUILTIN_SOUND_RECIPES.find((r) => r.id === "sfx.paper.flip");
    if (!recipe) throw new Error("recipe_missing");
    const a = join(dir, "det-a.wav");
    const b = join(dir, "det-b.wav");
    execFileSync("ffmpeg", ["-hide_banner", "-v", "error", ...buildBuiltinSoundArgs(recipe, a)]);
    execFileSync("ffmpeg", ["-hide_banner", "-v", "error", ...buildBuiltinSoundArgs(recipe, b)]);
    expect(readFileSync(a).equals(readFileSync(b))).toBe(true);
  });

  it.each([
    ["amb.rain_thunder.thunder_muffled", 10],
    ["amb.rain_thunder.thunder_crack", 9.5],
  ])("%s：雷声窗低频能量明显高于雨底", (id, thunderAt) => {
    const recipe = BUILTIN_SOUND_RECIPES.find((r) => r.id === id);
    if (!recipe) throw new Error("recipe_missing");
    const file = join(dir, `${id}.thunder.wav`);
    execFileSync("ffmpeg", ["-hide_banner", "-v", "error", ...buildBuiltinSoundArgs(recipe, file)]);
    const during = lowBandRmsDb(file, thunderAt, 2);
    const before = lowBandRmsDb(file, 3, 2);
    expect(during - before).toBeGreaterThan(6);
  });
});
