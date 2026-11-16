/**
 * 资产反向引用查询的契约回归：聚合函数 `resolveAssetReferences` 与它的 GET 路由。
 *
 * 跨层：`assetReverseLookup` 聚合（按剧集分组，识别悬空、脱链、跨项目等状态）→
 * `asset-references` route handler → 真实 sqlite（跑真实迁移）。
 * 替身：路由部分 mock 掉 `@/lib/server/guard` 与 `@/lib/server/context`，用来注入内存库并
 * 控制 `requireProject` 的结果；聚合函数部分不替身化数据库，脏数据（悬空 join 行）靠直接
 * 改库构造。这样取舍是为了让「found 与空结果必须可区分」这条契约两侧都能覆盖。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAssetReferences as lookup } from "./assetReverseLookup";
import { deleteScriptEpisodes } from "./dataObjects/scriptEpisodeCommands";
import { expectInvalidInputDto } from "./invalidInputDto";

function resolveAssetReferences(
  db: ReturnType<typeof makeDb>,
  input: {
    projectId: string;
    assetId: string;
    assetKind: "asset" | "derived_asset";
    userId?: string;
  },
) {
  return lookup(db, { userId: "usr_1", ...input });
}

function addOtherUser(db: ReturnType<typeof makeDb>) {
  db.insert(users).values({ id: "usr_2", name: "Other", passwordHash: "hash", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_private", userId: "usr_2", name: "私有项目", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_private",
      projectId: "prj_private",
      episode: 99,
      name: "私有剧集",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_private",
      projectId: "prj_private",
      scriptEpisodeId: "ep_private",
      subtitle: "私有分镜",
      order: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_private",
      projectId: "prj_private",
      scriptEpisodeId: "ep_private",
      prompt: "私有轨道",
      order: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

/** 两个项目（`prj_1` 是查询目标，`prj_2` 供跨项目用例）+ 三个剧集；时间戳固定为 1。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "P2", createdAt: 1, updatedAt: 1 })
    .run();
  for (const [id, episode] of [
    ["sep_e1", 1],
    ["sep_e2", 2],
    ["sep_e3", 3],
  ] as const) {
    db.insert(scriptEpisodes)
      .values({ id, projectId: "prj_1", episode, name: `EP${episode}`, createdAt: 1, updatedAt: 1 })
      .run();
  }
  return db;
}

/** 插一行角色资产，默认落在 `prj_1`。 */
function insertAsset(db: ReturnType<typeof makeDb>, id: string, name: string, projectId = "prj_1") {
  db.insert(assets)
    .values({ id, projectId, type: "character", name, createdAt: 1, updatedAt: 1 })
    .run();
}

/** 在 `prj_1` 的指定剧集下插一行分镜。 */
function insertStoryboard(db: ReturnType<typeof makeDb>, id: string, scriptEpisodeId: string) {
  db.insert(storyboards)
    .values({ id, projectId: "prj_1", scriptEpisodeId, order: 1, createdAt: 1, updatedAt: 1 })
    .run();
}

/** 在 `prj_1` 的指定剧集下插一行视频轨。 */
function insertTrack(db: ReturnType<typeof makeDb>, id: string, scriptEpisodeId: string) {
  db.insert(videoTracks)
    .values({ id, projectId: "prj_1", scriptEpisodeId, order: 1, createdAt: 1, updatedAt: 1 })
    .run();
}

/** 数据对象命令上下文：api 来源、固定 operationId，项目 id 可换。 */
const ctx = (projectId = "prj_1") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_1",
});

describe("resolveAssetReferences pure function", () => {
  // 复盘：docs/fixlog/2026-09-30-audit-auth-asset-lookup.md
  it("regression: 外部账号的资产和派生资产均不暴露存在性（2026-09-30）", () => {
    const db = makeDb();
    addOtherUser(db);
    insertAsset(db, "private_asset", "私有角色", "prj_private");
    db.insert(derivedAssets)
      .values({
        id: "private_derived",
        projectId: "prj_private",
        baseAssetId: "private_asset",
        kind: "pose",
        name: "私有派生",
        createdAt: 1,
      })
      .run();
    for (const [assetId, assetKind] of [
      ["private_asset", "asset"],
      ["private_derived", "derived_asset"],
    ] as const) {
      expect(resolveAssetReferences(db, { projectId: "prj_1", assetId, assetKind })).toEqual({
        found: false,
      });
    }
  });

  it("regression: 三类关系及其展示字段均限制在当前用户可见项目（2026-09-30）", () => {
    for (const projectId of ["prj_private", "prj_1"]) {
      const db = makeDb();
      addOtherUser(db);
      insertAsset(db, "A_private_links", "自有角色");
      // 第二组模拟历史脏 join：join 在自有项目，引用实体实际属于另一个用户。
      db.insert(scriptEpisodeAssets)
        .values({
          id: `sea_${projectId}`,
          projectId,
          scriptEpisodeId: "ep_private",
          assetId: "A_private_links",
          assetKind: "asset",
          createdAt: 1,
        })
        .run();
      db.insert(storyboardAssets)
        .values({
          id: `sba_${projectId}`,
          projectId,
          storyboardId: "sb_private",
          assetId: "A_private_links",
          assetKind: "asset",
          order: 0,
        })
        .run();
      db.insert(videoTrackReferences)
        .values({
          id: `vtr_${projectId}`,
          projectId,
          videoTrackId: "track_private",
          sourceId: "A_private_links",
          sourceKind: "asset",
          role: "identity_ref",
          order: 0,
        })
        .run();
      expect(
        resolveAssetReferences(db, {
          projectId: "prj_1",
          assetId: "A_private_links",
          assetKind: "asset",
        }),
      ).toEqual({ found: true, byEpisode: [] });
    }
  });

  it("regression: 分组剧集不能通过自有分镜或轨道泄露外部账号（2026-09-30）", () => {
    const db = makeDb();
    addOtherUser(db);
    insertAsset(db, "A_group", "自有角色");
    insertStoryboard(db, "SB_group", "ep_private");
    insertTrack(db, "VT_group", "ep_private");
    db.insert(storyboardAssets)
      .values({
        id: "sba_group",
        projectId: "prj_1",
        storyboardId: "SB_group",
        assetId: "A_group",
        assetKind: "asset",
        order: 0,
      })
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_group",
        projectId: "prj_1",
        videoTrackId: "VT_group",
        sourceId: "A_group",
        sourceKind: "asset",
        role: "identity_ref",
        order: 0,
      })
      .run();
    expect(
      resolveAssetReferences(db, { projectId: "prj_1", assetId: "A_group", assetKind: "asset" }),
    ).toEqual({ found: true, byEpisode: [] });
  });

  it("已软删除项目和未授权调用方项目不参与反查", () => {
    const db = makeDb();
    insertAsset(db, "A_deleted", "已删除", "prj_2");
    db.update(projects).set({ deletedAt: 2 }).where(eq(projects.id, "prj_2")).run();
    expect(
      resolveAssetReferences(db, { projectId: "prj_1", assetId: "A_deleted", assetKind: "asset" }),
    ).toEqual({ found: false });
    expect(
      resolveAssetReferences(db, { projectId: "prj_2", assetId: "A_deleted", assetKind: "asset" }),
    ).toEqual({ found: false });
  });
  it("active + multi-episode reuse: groups by episode, storyboard and video_track sources both active", () => {
    const db = makeDb();
    insertAsset(db, "A1", "Hero");
    insertStoryboard(db, "SB1", "sep_e1");
    insertStoryboard(db, "SB2", "sep_e2");
    insertTrack(db, "VT1", "sep_e1");
    db.insert(storyboardAssets)
      .values([
        {
          id: "sba_1",
          projectId: "prj_1",
          storyboardId: "SB1",
          assetId: "A1",
          assetKind: "asset",
          order: 0,
        },
        {
          id: "sba_2",
          projectId: "prj_1",
          storyboardId: "SB2",
          assetId: "A1",
          assetKind: "asset",
          order: 1,
        },
      ])
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_1",
        projectId: "prj_1",
        videoTrackId: "VT1",
        sourceKind: "asset",
        sourceId: "A1",
        role: "identity_ref",
        order: 0,
      })
      .run();

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A1",
      assetKind: "asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    const byEpisode = result.byEpisode;
    expect(byEpisode).toHaveLength(2);
    const e1 = byEpisode.find((g) => g.scriptEpisodeId === "sep_e1");
    const e2 = byEpisode.find((g) => g.scriptEpisodeId === "sep_e2");
    expect(e1?.episodeNumber).toBe(1);
    expect(e2?.episodeNumber).toBe(2);
    expect(e1?.items.map((i) => [i.source, i.status])).toEqual([
      ["storyboard", "active"],
      ["video_track", "active"],
    ]);
    expect(e2?.items.map((i) => [i.source, i.status])).toEqual([["storyboard", "active"]]);
  });

  it("confirmed empty: asset exists but has zero references → found:true, byEpisode:[]", () => {
    const db = makeDb();
    insertAsset(db, "A2", "Scene");
    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A2",
      assetKind: "asset",
    });
    expect(result).toEqual({ found: true, byEpisode: [] });
  });

  it("found:false: asset id does not exist anywhere → distinct from confirmed empty", () => {
    const db = makeDb();
    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "nope",
      assetKind: "asset",
    });
    expect(result).toEqual({ found: false });
  });

  it("dangling: storyboardAssets row survives while the storyboard row is gone", () => {
    const db = makeDb();
    insertAsset(db, "A3", "Prop");
    // 先造一条合法 join，再从库里直接删掉分镜行（模拟脏数据）让 join 悬空。
    // 必须临时关外键约束，否则正常删除会被 join 行挡住。
    insertStoryboard(db, "SB_GONE", "sep_e1");
    db.insert(storyboardAssets)
      .values({
        id: "sba_dangling",
        projectId: "prj_1",
        storyboardId: "SB_GONE",
        assetId: "A3",
        assetKind: "asset",
        order: 0,
      })
      .run();
    db.run("PRAGMA foreign_keys = OFF");
    db.delete(storyboards).where(eq(storyboards.id, "SB_GONE")).run();
    db.run("PRAGMA foreign_keys = ON");

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A3",
      assetKind: "asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.byEpisode).toHaveLength(1);
    expect(result.byEpisode[0]?.items[0]).toMatchObject({
      source: "storyboard",
      status: "dangling",
      scriptEpisodeId: null,
    });
  });

  it("unlinked_episode: storyboard survives with scriptEpisodeId nulled by deleteScriptEpisodes", () => {
    const db = makeDb();
    insertAsset(db, "A4", "Prop");
    insertStoryboard(db, "SB3", "sep_e3");
    db.insert(storyboardAssets)
      .values({
        id: "sba_ep",
        projectId: "prj_1",
        storyboardId: "SB3",
        assetId: "A4",
        assetKind: "asset",
        order: 0,
      })
      .run();
    deleteScriptEpisodes(db, ctx(), ["sep_e3"]);

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A4",
      assetKind: "asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.byEpisode).toHaveLength(1);
    expect(result.byEpisode[0]?.items[0]).toMatchObject({
      source: "storyboard",
      status: "unlinked_episode",
      storyboardId: "SB3",
      scriptEpisodeId: null,
    });
  });

  it("cross_project: join row's projectId differs from the target asset's projectId", () => {
    const db = makeDb();
    // A5 属于 prj_1，但 prj_2 里的一行 storyboardAssets 引用了它。
    insertAsset(db, "A5", "Cross");
    db.insert(storyboards)
      .values({
        id: "SB4",
        projectId: "prj_2",
        scriptEpisodeId: "sep_e1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_x",
        projectId: "prj_2",
        storyboardId: "SB4",
        assetId: "A5",
        assetKind: "asset",
        order: 0,
      })
      .run();

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A5",
      assetKind: "asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    const item = result.byEpisode.flatMap((g) => g.items)[0];
    expect(item).toMatchObject({
      source: "storyboard",
      status: "cross_project",
      targetProjectId: "prj_1",
    });
  });

  it("derived_asset kind: videoTrackReferences with sourceKind=derived_asset is found", () => {
    const db = makeDb();
    insertAsset(db, "A1", "Hero");
    db.insert(derivedAssets)
      .values({
        id: "D1",
        projectId: "prj_1",
        baseAssetId: "A1",
        kind: "pose",
        name: "正面全身",
        createdAt: 1,
      })
      .run();
    insertTrack(db, "VT2", "sep_e2");
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_2",
        projectId: "prj_1",
        videoTrackId: "VT2",
        sourceKind: "derived_asset",
        sourceId: "D1",
        role: "reference_image",
        order: 0,
      })
      .run();

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "D1",
      assetKind: "derived_asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    const item = result.byEpisode.flatMap((g) => g.items)[0];
    expect(item).toMatchObject({
      source: "video_track",
      status: "active",
      targetKind: "derived_asset",
      videoTrackId: "VT2",
      scriptEpisodeId: "sep_e2",
    });
  });

  it("episode source: scriptEpisodeAssets active link surfaces episodeNumber", () => {
    const db = makeDb();
    insertAsset(db, "A6", "Hero");
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_e1",
        assetId: "A6",
        assetKind: "asset",
        createdAt: 1,
      })
      .run();

    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "A6",
      assetKind: "asset",
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    const group = result.byEpisode[0];
    expect(group).toMatchObject({ scriptEpisodeId: "sep_e1", episodeNumber: 1 });
    expect(group?.items[0]).toMatchObject({
      source: "episode",
      status: "active",
      joinId: "sea_1",
      scriptEpisodeId: "sep_e1",
    });
  });

  it("derived_asset kind: missing id → found:false", () => {
    const db = makeDb();
    const result = resolveAssetReferences(db, {
      projectId: "prj_1",
      assetId: "ghost_derived",
      assetKind: "derived_asset",
    });
    expect(result).toEqual({ found: false });
  });
});

/**
 * mock 工厂会被提升到 import 之前，直接引用外部变量会报错，所以先用 `vi.hoisted` 建出来。
 * `serverContext` 返回 `{ db: {} }` 只是占位，路由用例里再换成真实内存库。
 */
const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(
    async (): Promise<{ id: string; userId: string } | null> => ({ id: "prj_1", userId: "usr_1" }),
  ),
  serverContext: vi.fn(() => ({ db: {} })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));

// 路由 import 必须放在 `vi.mock` 之后，才能拿到替身版本。
import { GET } from "../../app/api/projects/[projectId]/asset-references/route";

/** 构造 GET 请求；路由只读 query 参数，body 为空。 */
function getRequest(url: string) {
  return new Request(`http://localhost${url}`, { method: "GET" });
}

describe("asset-references route contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1", userId: "usr_1" });
  });

  it("404 when the project is missing", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(
      getRequest("/api/projects/prj_1/asset-references?assetId=A1&assetKind=asset"),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("400 when assetKind is invalid or assetId is missing", async () => {
    const db = makeDb();
    mocks.serverContext.mockReturnValue({ db });
    for (const [query, diagnostic] of [
      ["assetId=A1", "assetKind"],
      // zod 4 的枚举文案从 "Invalid enum value" 改为 "Invalid option: expected one of …"；
      // 这里断言出错字段名，不锁定具体文案。
      ["assetId=A1&assetKind=bogus", "assetKind"],
      ["assetKind=asset", "assetId"],
    ] as const) {
      const response = await GET(getRequest(`/api/projects/prj_1/asset-references?${query}`), {
        params: Promise.resolve({ projectId: "prj_1" }),
      });
      expect(response.status).toBe(400);
      // D-015：对象形 query 解析失败要在标准的 fields DTO 里点名出错的字段。
      expectInvalidInputDto(await response.json(), [diagnostic]);
    }
  });

  it("200 found:true passes through byEpisode grouping", async () => {
    const db = makeDb();
    mocks.serverContext.mockReturnValue({ db });
    insertAsset(db, "A1", "Hero");
    insertStoryboard(db, "SB1", "sep_e1");
    db.insert(storyboardAssets)
      .values({
        id: "sba_1",
        projectId: "prj_1",
        storyboardId: "SB1",
        assetId: "A1",
        assetKind: "asset",
        order: 0,
      })
      .run();

    const response = await GET(
      getRequest("/api/projects/prj_1/asset-references?assetId=A1&assetKind=asset"),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      found: true,
      byEpisode: [{ scriptEpisodeId: "sep_e1", items: [{ status: "active" }] }],
    });
  });

  it("200 found:false when the asset does not exist", async () => {
    const db = makeDb();
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(
      getRequest("/api/projects/prj_1/asset-references?assetId=ghost&assetKind=asset"),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ found: false });
  });

  it("regression: 真实路由使用已授权项目的用户域拒绝外部资产（2026-09-30）", async () => {
    const db = makeDb();
    addOtherUser(db);
    insertAsset(db, "private_asset", "私有角色", "prj_private");
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(
      getRequest("/api/projects/prj_1/asset-references?assetId=private_asset&assetKind=asset"),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ found: false });
  });

  it("500 lookup_failed when the aggregation throws, never an empty list", async () => {
    mocks.serverContext.mockReturnValue({
      db: {
        select: () => {
          throw new Error("db boom");
        },
      },
    });
    const response = await GET(
      getRequest("/api/projects/prj_1/asset-references?assetId=A1&assetKind=asset"),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "lookup_failed" });
  });
});
