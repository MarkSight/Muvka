/**
 * 波形峰值路由（D-1216）：他人项目 404、非音频或未就绪候选 409、超长 413、缓存命中不再解码、峰值不可用 500。
 *
 * 解码函数被替换为计数的假实现；Data Root 只建在 `CALLIOPE_TEMP_ROOT` 或 R: 下。
 */
import { join } from "node:path";
import { createDb, mediaCandidates, runMigrations } from "@muvka/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  db: null as unknown,
  visible: true,
  decode: vi.fn(),
}));

const isolated = await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/audio-peaks-route-test";
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "root-"));
  process.env.MUVKA_DATA_DIR = root;
  return { root };
});

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: fixture.db }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    fixture.visible && projectId === "prj_1" ? { id: projectId } : null,
}));
vi.mock("@/lib/server/ffmpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/ffmpeg")>()),
  decodeMonoPcm16: fixture.decode,
}));

const { GET } = await import("./route");
const { AudioTooLongError } = await import("@/lib/server/ffmpeg");

const ctx = (candidateId: string, projectId = "prj_1") => ({
  params: Promise.resolve({ projectId, candidateId }),
});
const request = (query = "") => new Request(`http://localhost/x${query}`);

function insert(id: string, over: Partial<typeof mediaCandidates.$inferInsert> = {}): string {
  (fixture.db as ReturnType<typeof createDb>)
    .insert(mediaCandidates)
    .values({
      id,
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: `storage/audio/${id}.wav`,
      state: "succeeded",
      createdAt: 1,
      ...over,
    })
    .run();
  return id;
}

beforeEach(() => {
  fixture.visible = true;
  fixture.decode.mockReset();
  fixture.decode.mockResolvedValue(Int16Array.from({ length: 16000 }, (_, i) => (i % 4) * 100));
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "packages",
      "db",
      "drizzle",
    ),
  );
  fixture.db = db;
  void isolated;
});

describe("GET peaks", () => {
  it("200 返回时长、档位与峰值，带不可变缓存头；缓存命中不再解码", async () => {
    const id = insert("mcd_ok");
    const response = await GET(request("?buckets=300"), ctx(id));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const body = await response.json();
    expect(body).toMatchObject({ durationMs: 2000, buckets: 512 });
    expect(body.peaks).toHaveLength(1024);
    expect(fixture.decode).toHaveBeenCalledTimes(1);

    const again = await GET(request("?buckets=300"), ctx(id));
    expect(await again.json()).toEqual(body);
    expect(fixture.decode).toHaveBeenCalledTimes(1);
  });

  it("项目不可见或候选属于别的项目 404", async () => {
    const id = insert("mcd_other", { projectId: "prj_2" });
    expect((await GET(request(), ctx(id))).status).toBe(404);
    expect((await GET(request(), ctx("mcd_missing"))).status).toBe(404);
    fixture.visible = false;
    expect((await GET(request(), ctx(insert("mcd_hidden")))).status).toBe(404);
    expect(fixture.decode).not.toHaveBeenCalled();
  });

  it("非音频、未成功或没有文件的候选 409 candidate_not_ready", async () => {
    for (const [id, over] of [
      ["mcd_img", { mediaKind: "image" }],
      ["mcd_fail", { state: "failed" }],
      ["mcd_nofile", { filePath: null }],
    ] as const) {
      const response = await GET(request(), ctx(insert(id, over)));
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe("candidate_not_ready");
    }
    expect(fixture.decode).not.toHaveBeenCalled();
  });

  it("超长 413 audio_too_long；其余解码失败 500 peaks_unavailable 且不透内部错误", async () => {
    fixture.decode.mockRejectedValueOnce(new AudioTooLongError());
    const tooLong = await GET(request(), ctx(insert("mcd_long")));
    expect(tooLong.status).toBe(413);
    expect((await tooLong.json()).error).toBe("audio_too_long");

    fixture.decode.mockRejectedValueOnce(new Error("secret internal path C:\\x"));
    const broken = await GET(request(), ctx(insert("mcd_broken")));
    expect(broken.status).toBe(500);
    const body = await broken.json();
    expect(body).toEqual({ error: "peaks_unavailable" });
  });
});
