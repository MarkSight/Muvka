import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveLocalMedia } from "./localMediaResolve";

/*
 * 分支表 13/14/16 行：批量下载依赖的读取闸门。这里用真实文件和真实 data root，
 * 路径计算放行的越权读取会在这里被抓住，而不是靠回读源码。
 */

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-media-")));
const root = join(scratch, "data");
const outside = join(scratch, "outside");
let roots: string[] = [];
let hasSymlink = false;
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;

beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = root;
  mkdirSync(join(root, "storage", "videos"), { recursive: true });
  mkdirSync(join(root, "projects", "prj_1", "uploads"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, "storage", "videos", "take.mp4"), "clip");
  writeFileSync(join(root, "storage", "videos", "empty.mp4"), "");
  writeFileSync(join(root, "projects", "prj_1", "uploads", "ref.png"), "ref");
  writeFileSync(join(outside, "secret.txt"), "secret");
  try {
    symlinkSync(join(outside, "secret.txt"), join(root, "storage", "videos", "escape.mp4"));
    hasSymlink = true;
  } catch {
    hasSymlink = false;
  }
  roots = [root];
});
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(scratch, { recursive: true, force: true });
});

describe("local media gate", () => {
  it("resolves a generated clip inside the storage root", () => {
    const resolved = resolveLocalMedia("storage/videos/take.mp4", roots, "prj_1");
    expect(resolved?.size).toBe(4);
    expect(resolved?.path).toBe(join(root, "storage", "videos", "take.mp4"));
  });

  it("resolves this project's own upload", () => {
    expect(resolveLocalMedia("projects/prj_1/uploads/ref.png", roots, "prj_1")).not.toBeNull();
  });

  it("row 16: refuses another project's upload", () => {
    expect(resolveLocalMedia("projects/prj_1/uploads/ref.png", roots, "prj_2")).toBeNull();
  });

  it("row 13: refuses a remote reference without touching the filesystem", () => {
    expect(resolveLocalMedia("https://cdn.example.com/a.mp4", roots, "prj_1")).toBeNull();
    expect(resolveLocalMedia("data:video/mp4;base64,AAAA", roots, "prj_1")).toBeNull();
  });

  it("row 14: refuses a file that is gone, empty, or absent", () => {
    expect(resolveLocalMedia("storage/videos/deleted.mp4", roots, "prj_1")).toBeNull();
    expect(resolveLocalMedia("storage/videos/empty.mp4", roots, "prj_1")).toBeNull();
    expect(resolveLocalMedia(null, roots, "prj_1")).toBeNull();
    expect(resolveLocalMedia("", roots, "prj_1")).toBeNull();
  });

  it("refuses a symlink pointing out of the data root", () => {
    if (!hasSymlink) return;
    expect(resolveLocalMedia("storage/videos/escape.mp4", roots, "prj_1")).toBeNull();
  });

  it("refuses a directory", () => {
    expect(resolveLocalMedia("storage/videos", roots, "prj_1")).toBeNull();
  });
});
