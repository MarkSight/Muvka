import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 轨道归档（整集下载 ZIP）的端到端测试：真实 SQLite、磁盘上的真实文件、真实 route，
 * 打出来的字节再交给系统 `unzip` 校验。只打桩鉴权守卫，因为它需要本夹具给不了的请求作用域。
 *
 * 用例名里的「row 11～16」对应 docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 第 5 节
 * 分支表的行号（设计来源 D-011）。
 * fixture 在 `beforeAll` 铺一次：两条本地有成片的轨、一条只失败过、一条指向远端 URL、一条指向已删除
 * 的文件——目的是一次覆盖「打包哪些、跳过哪些」。`X-Archive-Entry-Count` 与 `X-Archive-Skipped`
 * 是路由暴露的可观测计数，压缩包内容断言依赖系统 `unzip`，不可用时自动跳过。
 */

// 规范化为真实路径再当数据根：媒体路径策略比对的是真实路径，软链会带来两套写法。
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-archive-")));
const dataDir = join(scratch, "data");
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
process.env.MARKARTLAND_DATA_DIR = dataDir;

const mocks = vi.hoisted(() => ({ requireProject: vi.fn() }));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));

const { createDb, runMigrations, scriptEpisodes, videoCandidates, videoTracks } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");

/** 在数据根下写一段字节当视频文件，返回它相对数据根的 `dataRef`。 */
function clip(name: string, bytes: string): string {
  const ref = `storage/videos/${name}`;
  writeFileSync(join(dataDir, "storage", "videos", name), bytes);
  return ref;
}

/** `unzip` 是否可用；不可用时跳过压缩包内容断言，只保留响应头断言。 */
function unzipAvailable(): boolean {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  mkdirSync(join(dataDir, "storage", "videos"), { recursive: true });
  runMigrations(db);
  db.insert(scriptEpisodes)
    .values({ id: "ep_1", projectId: "prj_1", episode: 3, createdAt: 1, updatedAt: 1 })
    .run();
  const tracks = [
    { id: "t1", order: 0, selectedCandidateId: "c1", state: "succeeded" },
    { id: "t2", order: 1, selectedCandidateId: null, state: "failed" },
    { id: "t3", order: 2, selectedCandidateId: "c3", state: "succeeded" },
    { id: "t4", order: 3, selectedCandidateId: "c4", state: "succeeded" },
    { id: "t5", order: 4, selectedCandidateId: "c5", state: "succeeded" },
  ];
  for (const track of tracks) {
    db.insert(videoTracks)
      .values({
        ...track,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        prompt: "shot",
        durationSec: 3,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  // 五种形态各一条：t1/t3 是本地真实文件；t2 只失败过、没有成片；t4 指向上游留下的远端 URL；
  // t5 指向一个已经不存在的文件。
  const candidates = [
    { id: "c1", trackId: "t1", filePath: clip("one.mp4", "clip-one"), state: "succeeded" },
    { id: "c2", trackId: "t2", filePath: null, state: "failed" },
    { id: "c3", trackId: "t3", filePath: clip("three.mp4", "clip-three!"), state: "succeeded" },
    {
      id: "c4",
      trackId: "t4",
      filePath: "https://cdn.example.com/remote.mp4",
      state: "succeeded",
    },
    { id: "c5", trackId: "t5", filePath: "storage/videos/deleted.mp4", state: "succeeded" },
  ];
  for (const candidate of candidates) {
    db.insert(videoCandidates)
      .values({ ...candidate, projectId: "prj_1", createdAt: 1 })
      .run();
  }
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProject.mockResolvedValue({ id: "prj_1" });
});

function call(query: string) {
  return GET(new Request(`http://localhost/api/projects/prj_1/tracks/archive${query}`), {
    params: Promise.resolve({ projectId: "prj_1" }),
  });
}

describe("video track archive route", () => {
  it("row 12/13/14: packs every finished local take of the episode and skips the rest", async () => {
    const response = await call("?scriptEpisodeId=ep_1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/zip");
    expect(response.headers.get("Content-Disposition")).toContain('filename="EP03-videos.zip"');
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("2");
    // 跳过三条：t2 没有成片、t4 是远端 URL、t5 的文件已不在。
    expect(response.headers.get("X-Archive-Skipped")).toBe("3");

    const zipPath = join(scratch, "episode.zip");
    writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
    // 真的解一遍：条目名按轨道顺序编号，解出来的字节要与写入时一致。
    if (unzipAvailable()) {
      expect(execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" })).toContain(
        "No errors detected",
      );
      const out = join(scratch, "episode-out");
      execFileSync("unzip", ["-o", "-q", zipPath, "-d", out]);
      expect(readFileSync(join(out, "EP03-01.mp4"), "utf8")).toBe("clip-one");
      expect(readFileSync(join(out, "EP03-03.mp4"), "utf8")).toBe("clip-three!");
    }
  });

  it("row 11: narrows to the requested tracks", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t3,t4");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("1");
    const zipPath = join(scratch, "selected.zip");
    writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
    if (unzipAvailable()) {
      const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
      expect(listing).toContain("EP03-03.mp4");
      expect(listing).not.toContain("EP03-01.mp4");
    }
  });

  it("row 15: refuses when nothing in scope has a downloadable take", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t2,t4,t5");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no_media" });
  });

  it("row 16: ids outside the project simply drop out", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t1,someone-elses-track");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("1");
  });

  it("returns 404 for a project the caller does not own", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await call("?scriptEpisodeId=ep_1");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});
