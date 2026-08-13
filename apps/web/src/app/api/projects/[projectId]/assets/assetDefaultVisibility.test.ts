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

function makeDb() {
  const db = createDb(":memory:");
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

function insertDerived(db: ReturnType<typeof makeDb>, id: string, baseAssetId: string) {
  db.insert(derivedAssets)
    .values({ id, projectId: "prj_1", baseAssetId, kind: "costume", name: id, createdAt: 1 })
    .run();
}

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
    // A2 is default-visible but not explicitly linked → excluded without projectLibrary.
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
    // links still carries only the explicit mounts so the UI can group.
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
    // D1/D2 ride along via union base A1; D3 rides along via its explicit link.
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
