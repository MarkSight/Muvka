import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations } from "@markartland/db";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildStripAudioFfmpegArgs,
  readVideoNativeAudioPolicy,
  stripVideoAudioInPlace,
  writeVideoNativeAudioPolicy,
} from "./videoAudioPolicy";

const dir = mkdtempSync(join(tmpdir(), "video-audio-policy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("video native audio policy", () => {
  it("默认 keep，写入 mute 后读回 mute，再写回 keep", () => {
    const db = makeDb();
    expect(readVideoNativeAudioPolicy(db)).toBe("keep");
    writeVideoNativeAudioPolicy(db, "mute");
    expect(readVideoNativeAudioPolicy(db)).toBe("mute");
    writeVideoNativeAudioPolicy(db, "keep");
    expect(readVideoNativeAudioPolicy(db)).toBe("keep");
  });
});

describe("stripVideoAudioInPlace", () => {
  it("只复制视频流并丢弃音频（-c:v copy -an）", () => {
    const args = buildStripAudioFfmpegArgs("in.mp4", "out.mp4");
    expect(args).toEqual(["-y", "-i", "in.mp4", "-map", "0:v", "-c:v", "copy", "-an", "out.mp4"]);
  });

  it("成功时用去音轨结果覆盖原文件", async () => {
    const file = join(dir, "a.mp4");
    writeFileSync(file, "original");
    await stripVideoAudioInPlace(file, async (args) => {
      writeFileSync(args[args.length - 1] as string, "muted");
    });
    expect(readFileSync(file, "utf8")).toBe("muted");
    expect(existsSync(join(dir, "a.mute.mp4"))).toBe(false);
  });

  it("ffmpeg 失败时原文件不变且不残留临时文件", async () => {
    const file = join(dir, "b.mp4");
    writeFileSync(file, "original");
    await expect(
      stripVideoAudioInPlace(file, async (args) => {
        writeFileSync(args[args.length - 1] as string, "partial");
        throw new Error("ffmpeg_failed");
      }),
    ).rejects.toThrow("ffmpeg_failed");
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(existsSync(join(dir, "b.mute.mp4"))).toBe(false);
  });
});
