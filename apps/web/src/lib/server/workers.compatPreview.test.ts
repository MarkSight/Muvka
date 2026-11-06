/**
 * 兼容预览 worker（D-1118）：副本原子写入 `preview_cache`、已有副本即成功、超限回收最旧、
 * 缺工具与坏文件按不可重试失败、取消清理临时文件。
 *
 * ffmpeg 经 deps 注入：假实现只把输出文件写出来；参数形状由 `ffmpegCompat.test.ts` 锁定。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDb, resolveDataPath, runMigrations } from "@muvka/db";
import type { TaskRow } from "@muvka/tasks";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FfmpegAbortedError, FfmpegNotFoundError } from "./ffmpeg";
import {
  CompatPreviewError,
  compatPreviewCacheKey,
  compatPreviewDirectory,
  compatPreviewPath,
  runMediaCompatPreview,
} from "./mediaCompat";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E06-compat-worker";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const db = createDb(":memory:");
runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));

function source(name: string): string {
  const ref = `storage/videos/${name}`;
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, ref);
  return ref;
}

function taskFor(name: string, kind: "video" | "image" | "audio" = "video") {
  const sourceRef = source(name);
  const cacheKey = compatPreviewCacheKey({ dataRef: sourceRef, size: 1, mtimeMs: 1 });
  const task = {
    id: `tsk_${name}`,
    projectId: "prj_1",
    type: "media_compat_preview",
    state: "running",
    payload: { cacheKey, kind, sourceRef },
    relatedObject: null,
    model: null,
    createdAt: 1,
  } as unknown as TaskRow;
  return { task, cacheKey, output: compatPreviewPath(db, cacheKey, kind) };
}

const writingFfmpeg = (bytes = 4) =>
  vi.fn(async (args: string[]) => {
    const out = args[args.length - 1] as string;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.alloc(bytes));
  });

describe("runMediaCompatPreview", () => {
  it("writes the preview under preview_cache via a temp name and leaves no .part behind", async () => {
    const { task, output } = taskFor("a.mov");
    const runFfmpeg = writingFfmpeg();
    await runMediaCompatPreview(db, task, undefined, { runFfmpeg });
    expect(existsSync(output)).toBe(true);
    expect(output.endsWith(".mp4")).toBe(true);
    expect(output.startsWith(compatPreviewDirectory(db))).toBe(true);
    // ffmpeg 看到的输出是临时名，最终名只在 rename 之后出现
    const outArg = runFfmpeg.mock.calls[0]?.[0].at(-1);
    expect(outArg).toBe(`${output}.part`);
    expect(readdirSync(compatPreviewDirectory(db)).some((n) => n.endsWith(".part"))).toBe(false);
  });

  it("succeeds without rendering when the preview already exists", async () => {
    const { task, output } = taskFor("b.mov");
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, "done");
    const runFfmpeg = writingFfmpeg();
    await runMediaCompatPreview(db, task, undefined, { runFfmpeg });
    expect(runFfmpeg).not.toHaveBeenCalled();
  });

  it("evicts the oldest previews once the cache goes over the cap, keeping the new one", async () => {
    const dir = compatPreviewDirectory(db);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const old = join(dir, `${"0".repeat(64)}.mp4`);
    writeFileSync(old, Buffer.alloc(60));
    const { utimesSync } = await import("node:fs");
    utimesSync(old, new Date(Date.now() - 100_000), new Date(Date.now() - 100_000));
    const { task, output } = taskFor("c.mov");
    await runMediaCompatPreview(db, task, undefined, {
      runFfmpeg: writingFfmpeg(60),
      maxBytes: 100,
    });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(output)).toBe(true);
  });

  it("marks a missing media tool as unavailable and a failed transcode as failed, both non-retryable", async () => {
    const missing = taskFor("d.mov");
    const noTool = await runMediaCompatPreview(db, missing.task, undefined, {
      runFfmpeg: async () => {
        throw new FfmpegNotFoundError();
      },
    }).catch((e: unknown) => e);
    expect(noTool).toBeInstanceOf(CompatPreviewError);
    expect(noTool).toMatchObject({ code: "preview_unavailable", retry: { retry: false } });

    const broken = taskFor("e.mov");
    const failed = await runMediaCompatPreview(db, broken.task, undefined, {
      runFfmpeg: async (args) => {
        writeFileSync(args.at(-1) as string, "partial");
        throw new Error("decode error");
      },
    }).catch((e: unknown) => e);
    expect(failed).toMatchObject({ code: "preview_failed", retry: { retry: false } });
    expect(existsSync(`${broken.output}.part`)).toBe(false);
    expect(existsSync(broken.output)).toBe(false);
  });

  it("rejects a malformed payload and a missing source without running ffmpeg", async () => {
    const runFfmpeg = writingFfmpeg();
    const bad = {
      ...taskFor("f.mov").task,
      payload: { cacheKey: "../x", kind: "video" },
    } as TaskRow;
    await expect(runMediaCompatPreview(db, bad, undefined, { runFfmpeg })).rejects.toMatchObject({
      code: "preview_failed",
    });
    const gone = taskFor("g.mov");
    rmSync(resolveDataPath("storage/videos/g.mov"));
    await expect(
      runMediaCompatPreview(db, gone.task, undefined, { runFfmpeg }),
    ).rejects.toMatchObject({
      code: "preview_failed",
    });
    expect(runFfmpeg).not.toHaveBeenCalled();
  });

  it("cleans the temp file and rethrows when cancelled", async () => {
    const { task, output } = taskFor("h.mov");
    const controller = new AbortController();
    const error = await runMediaCompatPreview(db, task, controller.signal, {
      runFfmpeg: async (args) => {
        writeFileSync(args.at(-1) as string, "partial");
        controller.abort();
        throw new FfmpegAbortedError();
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegAbortedError);
    expect(existsSync(`${output}.part`)).toBe(false);
    expect(existsSync(output)).toBe(false);
  });

  it("uses png for images and m4a for audio", async () => {
    const image = taskFor("i.tiff", "image");
    const audio = taskFor("j.flac", "audio");
    await runMediaCompatPreview(db, image.task, undefined, { runFfmpeg: writingFfmpeg() });
    await runMediaCompatPreview(db, audio.task, undefined, { runFfmpeg: writingFfmpeg() });
    expect(image.output.endsWith(".png") && existsSync(image.output)).toBe(true);
    expect(audio.output.endsWith(".m4a") && existsSync(audio.output)).toBe(true);
  });
});
