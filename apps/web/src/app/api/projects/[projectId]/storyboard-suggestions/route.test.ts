/**
 * 分镜参考建议路由（D-806 / D-807）：待处理列表、批量采纳（单事务全成或全不成）与撤销。
 *
 * 跨层：真实路由 → 真实 SQLite（全量迁移）→ 拉片命令 owner → `applyStoryboardEdit`（采纳只走分镜写入 owner）。
 * 替身：只有登录会话；Data Root 指到 `CALLIOPE_TEMP_ROOT` 或 R: 下的任务目录。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E03-suggestion-routes";
mkdirSync(tempBase, { recursive: true });
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;

vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  referenceBreakdowns,
  runMigrations,
  storyboardReferenceSuggestions,
  storyboards,
  users,
} = await import("@muvka/db");
const { eq } = await import("drizzle-orm");
const {
  attachBreakdownTask,
  createReferenceBreakdown,
  createStoryboardSuggestions,
  materializeBreakdownShots,
  recordShotVision,
  recordShotKeyframe,
} = await import("@/lib/server/dataObjects/referenceBreakdownCommands");
const { referenceBreakdownShots } = await import("@muvka/db");

const db = createDb(":memory:");
runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { breakdownFailure } = await import("../breakdowns/contract");
const { GET } = await import("./route");
const { POST: RESOLVE } = await import("./resolve/route");
const { POST: REVERT } = await import("./[suggestionId]/revert/route");

afterAll(() => {
  delete process.env.MUVKA_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const revertCtx = (projectId: string, suggestionId: string) => ({
  params: Promise.resolve({ projectId, suggestionId }),
});
const post = (body: unknown) =>
  new Request("http://x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const listRequest = (query: string) => new Request(`http://x/api?${query}`);

function seedBoard(id: string, order: number) {
  db.insert(storyboards)
    .values({
      id,
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      order,
      durationSec: 3,
      visualPrompt: "原提示词",
      promptStatus: "authored",
      videoDesc: { shotSize: "wide", cameraMovement: "static" },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

/** 一份有两个镜头（第一个带视觉说明）的拉片，并为 sb_1 / sb_2 各建一条待处理建议。 */
function seedSuggestions(): { ids: string[]; breakdownId: string } {
  db.insert(mediaAssetVersions)
    .values({
      id: "ver_video",
      ownerUserId: "usr_1",
      dataRef: "storage/videos/ver_video.mp4",
      sha256: "s",
      byteLength: 10,
      mediaKind: "video",
      mediaType: "video/mp4",
      displayName: "ref.mp4",
      createdAt: 1,
    })
    .run();
  db.insert(mediaAssetMemberships)
    .values({
      id: "mem_1",
      scopeId: "scope_prj_1",
      mediaVersionId: "ver_video",
      sourceKind: "upload",
      sourceId: "ver_video",
      createdAt: 1,
    })
    .run();
  const created = createReferenceBreakdown(db, {
    projectId: "prj_1",
    sourceMediaVersionId: "ver_video",
  });
  if (!created.ok) throw new Error("create failed");
  const breakdownId = created.value.breakdown.id;
  attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_1" });
  materializeBreakdownShots(db, {
    projectId: "prj_1",
    breakdownId,
    expectedTaskId: "tsk_1",
    shots: [
      { startMs: 0, endMs: 2_000, cutScore: null },
      { startMs: 2_000, endMs: 5_500, cutScore: 0.8 },
    ],
  });
  const shots = db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, breakdownId))
    .orderBy(referenceBreakdownShots.ord)
    .all();
  for (const shot of shots) {
    recordShotKeyframe(db, {
      projectId: "prj_1",
      breakdownId,
      expectedTaskId: "tsk_1",
      shotId: shot.id,
      keyframeRef: `storage/intermediate/breakdowns/${breakdownId}/frames/${shot.ord}.jpg`,
    });
    recordShotVision(db, {
      projectId: "prj_1",
      breakdownId,
      expectedTaskId: "tsk_1",
      shotId: shot.id,
      visionState: "done",
      vision: { shotSize: "close_up", cameraMovement: "push_in" },
    });
  }
  seedBoard("sb_1", 0);
  seedBoard("sb_2", 1);
  const made = createStoryboardSuggestions(db, {
    projectId: "prj_1",
    breakdownId,
    scriptEpisodeId: "sep_1",
    mapping: [
      { shotId: shots[0]?.id as string, storyboardId: "sb_1" },
      { shotId: shots[1]?.id as string, storyboardId: "sb_2" },
    ],
    fields: ["shotSize", "cameraMovement", "durationSec"],
  });
  if (!made.ok) throw new Error("suggestions failed");
  const rows = db.select().from(storyboardReferenceSuggestions).all();
  const byBoard = new Map(rows.map((row) => [row.storyboardId, row.id]));
  return { ids: [byBoard.get("sb_1") as string, byBoard.get("sb_2") as string], breakdownId };
}

const board = (id: string) => db.select().from(storyboards).where(eq(storyboards.id, id)).get();

beforeEach(() => {
  for (const table of [
    referenceBreakdowns,
    mediaAssetMemberships,
    mediaAssetVersions,
    storyboards,
    creationScopes,
    projects,
    users,
  ]) {
    db.delete(table).run();
  }
  db.insert(users)
    .values([
      { id: "usr_1", name: "U1", passwordHash: "h", createdAt: 1 },
      { id: "usr_2", name: "U2", passwordHash: "h", createdAt: 1 },
    ])
    .run();
  for (const [id, userId] of [
    ["prj_1", "usr_1"],
    ["prj_2", "usr_2"],
  ] as const) {
    db.insert(projects).values({ id, userId, name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(creationScopes)
      .values({
        id: `scope_${id}`,
        ownerUserId: userId,
        projectId: id,
        kind: "project",
        createdAt: 1,
      })
      .run();
  }
  mocks.currentUserId.mockResolvedValue("usr_1");
});

describe("D-807 列表与项目隔离", () => {
  it("他人项目 404；缺 scriptEpisodeId 400；只返回待处理建议与分镜当前值", async () => {
    const { ids } = seedSuggestions();
    expect((await GET(listRequest("scriptEpisodeId=sep_1"), ctx("prj_2"))).status).toBe(404);
    expect((await RESOLVE(post({ items: [] }), ctx("prj_2"))).status).toBe(404);
    expect(
      (await REVERT(post({ fields: ["durationSec"] }), revertCtx("prj_2", ids[0] as string)))
        .status,
    ).toBe(404);

    const missing = await GET(listRequest(""), ctx("prj_1"));
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe("invalid_input");

    const listed = await GET(listRequest("scriptEpisodeId=sep_1"), ctx("prj_1"));
    expect(listed.status).toBe(200);
    const { suggestions } = (await listed.json()) as {
      suggestions: Array<{
        id: string;
        current: { durationSec: number };
        keyframeUrl: string | null;
      }>;
    };
    expect(suggestions.map((item) => item.id)).toEqual(ids);
    expect(suggestions[0]?.current.durationSec).toBe(3);
    expect(suggestions[0]?.keyframeUrl).toContain("/api/projects/prj_1/media?path=");
  });
});

describe("D-807 批量采纳", () => {
  it("输入校验负例 400（空、超 200、字段非法、重复 id）", async () => {
    const { ids } = seedSuggestions();
    const item = (suggestionId: string, adopt: string[] = [], dismiss: string[] = []) => ({
      suggestionId,
      adopt,
      dismiss,
    });
    for (const body of [
      {},
      { items: [] },
      { items: Array.from({ length: 201 }, (_, index) => item(`rsg_${index}`, ["durationSec"])) },
      { items: [item(ids[0] as string, ["bogus"])] },
      { items: [item(ids[0] as string, ["durationSec"]), item(ids[0] as string, ["shotSize"])] },
      { items: [item(ids[0] as string)] },
    ]) {
      const response = await RESOLVE(post(body), ctx("prj_1"));
      expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
  });

  it("采纳只改所选字段、不重置提示词状态，响应带每条的 previous", async () => {
    const { ids } = seedSuggestions();
    const response = await RESOLVE(
      post({
        items: [
          { suggestionId: ids[0], adopt: ["durationSec", "shotSize"], dismiss: ["cameraMovement"] },
        ],
      }),
      ctx("prj_1"),
    );
    expect(response.status).toBe(200);
    const { results } = (await response.json()) as {
      results: Array<{ suggestionId: string; previous: Record<string, unknown> }>;
    };
    expect(results).toEqual([
      { suggestionId: ids[0], previous: { durationSec: 3, shotSize: "wide" } },
    ]);
    const after = board("sb_1");
    expect(after?.durationSec).toBe(2);
    expect((after?.videoDesc as Record<string, unknown>).shotSize).toBe("close_up");
    expect((after?.videoDesc as Record<string, unknown>).cameraMovement).toBe("static");
    expect(after?.promptStatus).toBe("authored");
    expect(after?.visualPrompt).toBe("原提示词");
    expect(
      db
        .select()
        .from(storyboardReferenceSuggestions)
        .where(eq(storyboardReferenceSuggestions.id, ids[0] as string))
        .get()?.state,
    ).toBe("resolved");
  });

  it("批量全成或全不成：后一条失败时前一条的分镜写入与建议状态都回滚", async () => {
    const { ids } = seedSuggestions();
    const response = await RESOLVE(
      post({
        items: [
          { suggestionId: ids[0], adopt: ["durationSec"], dismiss: [] },
          { suggestionId: "rsg_missing", adopt: ["durationSec"], dismiss: [] },
        ],
      }),
      ctx("prj_1"),
    );
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("suggestion_not_found");
    expect(board("sb_1")?.durationSec).toBe(3);
    expect(
      db
        .select()
        .from(storyboardReferenceSuggestions)
        .where(eq(storyboardReferenceSuggestions.id, ids[0] as string))
        .get()?.state,
    ).toBe("pending");
  });

  it("已处理的建议再采纳 409 suggestion_not_pending，分镜保持上次采纳后的值", async () => {
    const { ids } = seedSuggestions();
    const body = {
      items: [
        { suggestionId: ids[0], adopt: ["durationSec", "shotSize", "cameraMovement"], dismiss: [] },
      ],
    };
    expect((await RESOLVE(post(body), ctx("prj_1"))).status).toBe(200);
    const again = await RESOLVE(post(body), ctx("prj_1"));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe("suggestion_not_pending");
  });

  it("分镜写入 owner 拒绝（suggestion_edit_rejected）映射为 422，状态冲突类映射为 409", () => {
    const failure = (code: string, base: "invalid_input" | "version_conflict") => ({
      ok: false as const,
      code: base,
      message: "m",
      retryable: false,
      details: { code },
    });
    expect(breakdownFailure(failure("suggestion_edit_rejected", "invalid_input"))).toEqual({
      error: "suggestion_edit_rejected",
      status: 422,
    });
    expect(breakdownFailure(failure("suggestion_revert_conflict", "version_conflict")).status).toBe(
      409,
    );
    expect(breakdownFailure(failure("task_superseded", "version_conflict")).status).toBe(409);
  });
});

describe("D-807 撤销", () => {
  it("撤销恢复采纳前一刻的值，字段与建议回到待处理", async () => {
    const { ids } = seedSuggestions();
    await RESOLVE(
      post({ items: [{ suggestionId: ids[0], adopt: ["durationSec"], dismiss: [] }] }),
      ctx("prj_1"),
    );
    const response = await REVERT(
      post({ fields: ["durationSec"] }),
      revertCtx("prj_1", ids[0] as string),
    );
    expect(response.status).toBe(200);
    const { suggestion } = (await response.json()) as {
      suggestion: { state: string; fieldStates: Record<string, string> };
    };
    expect(suggestion.state).toBe("pending");
    expect(suggestion.fieldStates.durationSec).toBe("pending");
    expect(board("sb_1")?.durationSec).toBe(3);
  });

  it("采纳后分镜值被改过 409 suggestion_revert_conflict 且不改分镜", async () => {
    const { ids } = seedSuggestions();
    await RESOLVE(
      post({ items: [{ suggestionId: ids[0], adopt: ["durationSec"], dismiss: [] }] }),
      ctx("prj_1"),
    );
    db.update(storyboards).set({ durationSec: 9 }).where(eq(storyboards.id, "sb_1")).run();
    const response = await REVERT(
      post({ fields: ["durationSec"] }),
      revertCtx("prj_1", ids[0] as string),
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("suggestion_revert_conflict");
    expect(board("sb_1")?.durationSec).toBe(9);
  });

  it("未知建议 404，fields 缺失或为空 400", async () => {
    const { ids } = seedSuggestions();
    const missing = await REVERT(
      post({ fields: ["durationSec"] }),
      revertCtx("prj_1", "rsg_missing"),
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("suggestion_not_found");
    for (const body of [{}, { fields: [] }, { fields: ["bogus"] }]) {
      const response = await REVERT(post(body), revertCtx("prj_1", ids[0] as string));
      expect(response.status).toBe(400);
    }
  });
});
