/**
 * 音频上传共用防线：按文件头识别容器（含口述录音的 webm）、残留口述临时目录清扫（D-815）。
 * 临时目录只放 R: 或 CALLIOPE_TEMP_ROOT。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DICTATION_STALE_DIR_MS, sniffAudioFormat, sweepStaleDictationDirs } from "./audioUpload";

const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
const ogg = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]);

describe("sniffAudioFormat webm", () => {
  it("recognizes the EBML header only when webm is in the allowed list", () => {
    expect(sniffAudioFormat(webm, ["webm", "ogg", "m4a", "wav"])).toEqual({
      format: "webm",
      mime: "audio/webm",
    });
    // 既有调用方的允许列表不含 webm：行为不变，仍然拒收。
    expect(sniffAudioFormat(webm, ["wav", "mp3", "m4a", "ogg"])).toBeNull();
  });

  it("still recognizes the other containers and rejects garbage", () => {
    expect(sniffAudioFormat(ogg, ["webm", "ogg"])?.format).toBe("ogg");
    expect(
      sniffAudioFormat(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), ["webm", "ogg", "wav"]),
    ).toBeNull();
    expect(sniffAudioFormat(Uint8Array.from([0x1a, 0x45]), ["webm"])).toBeNull();
  });
});

describe("sweepStaleDictationDirs", () => {
  let root = "";
  beforeEach(() => {
    const base = process.env.CALLIOPE_TEMP_ROOT ?? tmpdir();
    mkdirSync(base, { recursive: true });
    root = mkdtempSync(join(base, "dictation-sweep-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeDir(name: string, ageMs: number, now: number): string {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "input.webm"), "x");
    const when = new Date(now - ageMs);
    utimesSync(dir, when, when);
    return dir;
  }

  it("removes only directories older than one hour and keeps fresh ones and plain files", () => {
    const now = Date.now();
    const stale = makeDir("dic_old", DICTATION_STALE_DIR_MS + 60_000, now);
    const fresh = makeDir("dic_new", 60_000, now);
    const strayFile = join(root, "note.txt");
    writeFileSync(strayFile, "keep");
    utimesSync(
      strayFile,
      new Date(now - 10 * DICTATION_STALE_DIR_MS),
      new Date(now - 10 * DICTATION_STALE_DIR_MS),
    );

    expect(sweepStaleDictationDirs(root, now)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(strayFile)).toBe(true);
  });

  it("is a no-op when the speech directory does not exist", () => {
    expect(sweepStaleDictationDirs(join(root, "missing"), Date.now())).toBe(0);
  });
});
