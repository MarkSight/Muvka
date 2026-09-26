/**
 * 项目级默认可见集合的契约测试：资产集合查询的并集语义与 UI 分组切分。
 *
 * 两个 describe 一个验路由（真实 SQLite + 真实 route，只打桩项目守卫），一个验纯函数
 * `splitEpisodeAssetIds`。设计来源 docs/designs/2026-08-12-资产柜与引用反查.md 的 D-019/D-020。
 * 契约要点：不给 `scriptEpisodeId` 时返回全部项目资产、不受默认可见影响；给了就只回显式挂载，
 * 只有带 `projectLibrary=1` 才并上 `projectDefaultVisible=true` 的资产；`links` 始终只装显式挂载，
 * 界面据此分组；同一资产既挂载又默认可见时去重且归「已用于本集」。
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
  users,
} from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { splitEpisodeAssetIds } from "../../../../p/[projectId]/assets/assetDefaultVisibilityModel";

/** 建内存库并跑到最新迁移，再铺一个项目与一集剧本；每个用例各建一份，互不干扰。 */
function makeDb() {
  const db = createDb(":memory:");
  // 往上八层到仓库根：本文件在 apps/web/src/app/api/projects/[projectId]/assets 下。
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_e1",
      projectId: "prj_1",
      episode: 1,
      name: "EP1",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

/** 插一条资产行；`defaultVisible` 缺省为 true（等于用户没有主动关闭默认可见）。 */
function insertAsset(
  db: ReturnType<typeof makeDb>,
  id: string,
  opts: { defaultVisible?: boolean } = {},
) {
  db.insert(assets)
    .values({
      id,
      projectId: "prj_1",
      type: "character",
      name: id,
      projectDefaultVisible: opts.defaultVisible ?? true,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

/** 插一条衍生资产行；`baseAssetId` 决定它随哪个基础资产进入并集。 */
function insertDerived(db: ReturnType<typeof makeDb>, id: string, baseAssetId: string) {
  db.insert(derivedAssets)
    .values({ id, projectId: "prj_1", baseAssetId, kind: "costume", name: id, createdAt: 1 })
    .run();
}

/** 插一条「本集显式挂载」行；`assetKind` 区分挂的是基础资产还是衍生资产。 */
function insertLink(
  db: ReturnType<typeof makeDb>,
  id: string,
  assetId: string,
  assetKind: "asset" | "derived_asset" = "asset",
) {
  db.insert(scriptEpisodeAssets)
    .values({
      id,
      projectId: "prj_1",
      scriptEpisodeId: "sep_e1",
      assetId,
      assetKind,
      createdAt: 1,
    })
    .run();
}

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "prj_1" })),
  serverContext: vi.fn(() => ({ db: {} })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));

import { GET } from "./route";

/** 造一个 GET 请求；`query` 含前导 `?`，由调用方写。 */
function getRequest(query: string) {
  return new Request(`http://localhost/api/projects/prj_1/assets${query}`, { method: "GET" });
}

const params = { params: Promise.resolve({ projectId: "prj_1" }) };

describe("E06 route union query (D-020)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
  });

  it("404 when the project is missing", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(getRequest(""), params);
    expect(response.status).toBe(404);
  });

  it("no scriptEpisodeId returns all project assets with empty links (unaffected by default visibility)", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertAsset(db, "A2", { defaultVisible: false });
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest(""), params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.assets.map((a: { id: string }) => a.id).sort()).toEqual(["A1", "A2"]);
    expect(body.links).toEqual([]);
  });

  it("scriptEpisodeId without projectLibrary keeps exact mounts (EpisodeAssetsPanel preserved)", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertAsset(db, "A2", { defaultVisible: true });
    insertLink(db, "L1", "A1");
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest("?scriptEpisodeId=sep_e1"), params);
    const body = await response.json();
    // A2 虽然默认可见，但没有显式挂载：不带 `projectLibrary` 时不属于本集，必须排除。
    expect(body.assets.map((a: { id: string }) => a.id)).toEqual(["A1"]);
  });

  it("projectLibrary=1 unions explicit mounts with default-visible assets", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertAsset(db, "A2", { defaultVisible: true });
    insertAsset(db, "A3", { defaultVisible: false });
    insertLink(db, "L1", "A1");
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest("?scriptEpisodeId=sep_e1&projectLibrary=1"), params);
    const body = await response.json();
    expect(body.assets.map((a: { id: string }) => a.id).sort()).toEqual(["A1", "A2"]);
    // `links` 里只装显式挂载，界面才能把「已用于本集」与「项目库」分开渲染。
    expect(body.links.map((l: { assetId: string }) => l.assetId)).toEqual(["A1"]);
  });

  it("projectDefaultVisible=false asset is excluded from the union even when another is visible", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertAsset(db, "A3", { defaultVisible: false });
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest("?scriptEpisodeId=sep_e1&projectLibrary=1"), params);
    const body = await response.json();
    expect(body.assets.map((a: { id: string }) => a.id)).toEqual(["A1"]);
  });

  it("union dedupes an asset that is both linked and default-visible", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertLink(db, "L1", "A1");
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest("?scriptEpisodeId=sep_e1&projectLibrary=1"), params);
    const body = await response.json();
    expect(body.assets.map((a: { id: string }) => a.id)).toEqual(["A1"]);
  });

  it("union includes derived rows of union base assets and explicit derived links", async () => {
    const db = makeDb();
    insertAsset(db, "A1", { defaultVisible: true });
    insertDerived(db, "D1", "A1");
    insertDerived(db, "D2", "A1");
    insertAsset(db, "A2", { defaultVisible: false });
    insertDerived(db, "D3", "A2");
    insertLink(db, "LD", "D3", "derived_asset");
    mocks.serverContext.mockReturnValue({ db });
    const response = await GET(getRequest("?scriptEpisodeId=sep_e1&projectLibrary=1"), params);
    const body = await response.json();
    // D1/D2 随并集里的基础资产 A1 一起进来；D3 则靠自己的显式挂载进来（它的基础资产 A2 不可见）。
    expect(body.derivedAssets.map((d: { id: string }) => d.id).sort()).toEqual(["D1", "D2", "D3"]);
  });
});

describe("E06 splitEpisodeAssetIds grouping (D-019/D-020)", () => {
  it("explicit mounts land in used, default-visible-only land in library", () => {
    const groups = splitEpisodeAssetIds(
      [{ id: "L1", assetKind: "asset", assetId: "A1" }],
      ["A1", "A2"],
      ["D1"],
    );
    expect(groups.used.assets).toEqual(["A1"]);
    expect(groups.library.assets).toEqual(["A2"]);
    expect(groups.used.derivedAssets).toEqual([]);
    expect(groups.library.derivedAssets).toEqual(["D1"]);
  });

  it("an asset that is both linked and default-visible appears only in used (explicit wins)", () => {
    const groups = splitEpisodeAssetIds(
      [{ id: "L1", assetKind: "asset", assetId: "A1" }],
      ["A1"],
      [],
    );
    expect(groups.used.assets).toEqual(["A1"]);
    expect(groups.library.assets).toEqual([]);
  });

  it("derived ids split by their own links", () => {
    const groups = splitEpisodeAssetIds(
      [{ id: "L1", assetKind: "derived_asset", assetId: "D1" }],
      [],
      ["D1", "D2"],
    );
    expect(groups.used.derivedAssets).toEqual(["D1"]);
    expect(groups.library.derivedAssets).toEqual(["D2"]);
  });

  it("no links → everything lands in library", () => {
    const groups = splitEpisodeAssetIds([], ["A1"], ["D1"]);
    expect(groups.used.assets).toEqual([]);
    expect(groups.library.assets).toEqual(["A1"]);
    expect(groups.used.derivedAssets).toEqual([]);
    expect(groups.library.derivedAssets).toEqual(["D1"]);
  });
});
