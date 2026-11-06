/**
 * D-1102 画布粘贴：真实内存库 + 假存储。一个文件一次请求，同一事务内建媒体版本、项目范围成员、
 * 本集挂载资产行与画布位置；相同字节复用版本并丢弃暂存字节；资产创建失败整体回滚。
 */
import { join } from "node:path";
import {
  type MuvkaDb,
  assets,
  createDb,
  episodeProductionWorkspaces,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  db: null as unknown,
  userId: "usr_1" as string | null,
  visible: true,
  failCreateAsset: false,
  stored: [] as string[],
  discarded: [] as string[],
}));

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: fixture.db }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    fixture.visible && projectId === "prj_1" ? { id: projectId } : null,
}));
vi.mock("@/lib/server/storage", () => ({
  storeBytes: () => {
    const ref = `data/storage/images/obj_${fixture.stored.length + 1}.bin`;
    fixture.stored.push(ref);
    return ref;
  },
  discardStoredFile: (ref: string) => {
    fixture.discarded.push(ref);
  },
}));
vi.mock("@/lib/server/dataObjects/assetCommands", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/server/dataObjects/assetCommands")>();
  return {
    ...original,
    createAsset: (...args: Parameters<typeof original.createAsset>) =>
      fixture.failCreateAsset
        ? { ok: false as const, code: "operation_failed" }
        : original.createAsset(...args),
  };
});

const { POST } = await import("./route");
const { uniqueAssetName } = await import("@/lib/server/dataObjects/assetCommands");
const { pasteMediaIntoCanvas, pasteAssetBaseName } = await import("@/lib/server/canvasPaste");

const migrations = join(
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
  "packages",
  "db",
  "drizzle",
);
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MP4 = [0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];
const MP3 = [0x49, 0x44, 0x33, 4, 0, 0];

const ctx = () => ({ params: Promise.resolve({ projectId: "prj_1" }) });

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  for (const id of ["usr_1", "usr_2"]) {
    db.insert(users).values({ id, name: id, passwordHash: "h", locale: "en", createdAt: 1 }).run();
  }
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_2", name: "Q", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({ id: "ep_1", projectId: "prj_1", episode: 1, name: "E", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({ id: "ep_2", projectId: "prj_2", episode: 1, name: "E", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function paste(fields: Record<string, string | File | undefined>): Promise<Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) form.set(key, value);
  }
  return POST(new Request("http://localhost/x", { method: "POST", body: form }), ctx());
}

const png = (name = "shot.png", extra: number[] = []) =>
  new File([new Uint8Array([...PNG, ...extra])], name, { type: "image/png" });

const base = (file: File, overrides: Record<string, string | undefined> = {}) => ({
  episodeId: "ep_1",
  file,
  assetType: "character",
  x: "120",
  y: "-40",
  ...overrides,
});

let db: MuvkaDb;
beforeEach(() => {
  db = makeDb();
  fixture.db = db;
  fixture.userId = "usr_1";
  fixture.visible = true;
  fixture.failCreateAsset = false;
  fixture.stored = [];
  fixture.discarded = [];
});

describe("POST /api/projects/[projectId]/canvas/paste", () => {
  it("creates media version, project-scope membership, episode-linked asset and position in one transaction", async () => {
    const response = await paste(base(png("hero.png")));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.nodeId).toBe(`as:${body.asset.id}`);
    expect(body.reusedVersion).toBe(false);
    expect(body.positions).toEqual({ [body.nodeId]: { x: 120, y: -40 } });
    expect(body.asset).toMatchObject({
      type: "character",
      name: "hero",
      referenceImagePath: fixture.stored[0],
    });

    const versions = db.select().from(mediaAssetVersions).all();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ id: body.mediaVersionId, ownerUserId: "usr_1" });
    const memberships = db.select().from(mediaAssetMemberships).all();
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      mediaVersionId: body.mediaVersionId,
      sourceKind: "canvas_paste",
      sourceId: body.asset.id,
    });
    expect(db.select().from(scriptEpisodeAssets).all()).toMatchObject([
      { scriptEpisodeId: "ep_1", assetId: body.asset.id, assetKind: "asset" },
    ]);
    const layout = db
      .select()
      .from(episodeProductionWorkspaces)
      .where(eq(episodeProductionWorkspaces.kind, "infinite_canvas"))
      .get();
    expect((layout?.structured as { positions: unknown }).positions).toEqual(body.positions);
    expect(fixture.discarded).toEqual([]);
  });

  it("reuses identical bytes as the same version and discards the staged file", async () => {
    const first = await (await paste(base(png("a.png")))).json();
    const second = await (await paste(base(png("b.png")))).json();
    expect(second.mediaVersionId).toBe(first.mediaVersionId);
    expect(second.reusedVersion).toBe(true);
    expect(second.asset.id).not.toBe(first.asset.id);
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(1);
    // 复用的资产路径指向旧版本字节，被丢弃的是第二次刚落的重复字节。
    expect(second.asset.referenceImagePath).toBe(fixture.stored[0]);
    expect(fixture.discarded).toEqual([fixture.stored[1]]);
  });

  it("same file name twice yields two assets with de-duplicated names", async () => {
    const first = await (await paste(base(png("shot.png", [1])))).json();
    const second = await (await paste(base(png("shot.png", [2])))).json();
    const third = await (await paste(base(png("shot.png", [3])))).json();
    expect([first.asset.name, second.asset.name, third.asset.name]).toEqual([
      "shot",
      "shot 2",
      "shot 3",
    ]);
    expect(db.select().from(assets).all()).toHaveLength(3);
  });

  it("uses the localized base name for generic clipboard file names", async () => {
    const body = await (await paste(base(png("image.png"), { baseName: "Pasted picture" }))).json();
    expect(body.asset.name).toBe("Pasted picture");
  });

  it("stores video as a clip asset and audio as an audio asset regardless of assetType", async () => {
    const video = await (
      await paste(
        base(new File([new Uint8Array(MP4)], "move.mp4", { type: "video/mp4" }), {
          assetType: undefined,
        }),
      )
    ).json();
    expect(video.asset).toMatchObject({ type: "clip", filePath: fixture.stored[0] });
    expect(video.asset.referenceImagePath).toBeNull();
    const audio = await (
      await paste(
        base(new File([new Uint8Array(MP3)], "voice.mp3", { type: "audio/mpeg" }), {
          assetType: "character",
        }),
      )
    ).json();
    expect(audio.asset).toMatchObject({ type: "audio", filePath: fixture.stored[1] });
  });

  it("rejects spoofed mime / invalid asset type / unsupported mime / invalid fields", async () => {
    const spoofed = await paste(
      base(new File([new Uint8Array([1, 2, 3, 4])], "x.png", { type: "image/png" })),
    );
    expect(spoofed.status).toBe(400);
    expect((await spoofed.json()).error).toBe("spoofed_mime");

    for (const assetType of [undefined, "clip", "audio", "episode"]) {
      const response = await paste(base(png(), { assetType }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_asset_type");
    }

    const unsupported = await paste(
      base(new File([new Uint8Array(PNG)], "x.svg", { type: "image/svg+xml" })),
    );
    expect((await unsupported.json()).error).toBe("unsupported_mime");

    const badFields = await paste(base(png(), { x: "abc", y: undefined, episodeId: " " }));
    expect(badFields.status).toBe(400);
    expect(await badFields.json()).toEqual({
      error: "invalid_input",
      fields: ["episodeId", "x", "y"],
    });
    expect(fixture.stored).toEqual([]);
    expect(db.select().from(assets).all()).toHaveLength(0);
  });

  it("returns 404 for a foreign episode, a foreign project, and 401 when signed out", async () => {
    const foreignEpisode = await paste(base(png(), { episodeId: "ep_2" }));
    expect(foreignEpisode.status).toBe(404);
    expect((await foreignEpisode.json()).error).toBe("not_found");

    fixture.visible = false;
    expect((await paste(base(png()))).status).toBe(404);

    fixture.visible = true;
    fixture.userId = null;
    expect((await paste(base(png()))).status).toBe(401);
    expect(fixture.stored).toEqual([]);
  });

  it("rolls back and discards the staged file when asset creation fails", async () => {
    fixture.failCreateAsset = true;
    const response = await paste(base(png()));
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("storage_error");
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(0);
    expect(db.select().from(mediaAssetMemberships).all()).toHaveLength(0);
    expect(db.select().from(assets).all()).toHaveLength(0);
    expect(db.select().from(episodeProductionWorkspaces).all()).toHaveLength(0);
    expect(fixture.discarded).toEqual(fixture.stored);
  });
});

describe("pasteMediaIntoCanvas limits", () => {
  it("caps a single file at the smaller of the kind limit and the request limit (32 MiB)", () => {
    const bytes = new Uint8Array(33 * 1024 * 1024);
    bytes.set(PNG);
    const result = pasteMediaIntoCanvas(db, {
      userId: "usr_1",
      projectId: "prj_1",
      episodeId: "ep_1",
      file: { name: "big.png", type: "image/png", bytes },
      assetType: "scene",
      position: { x: 0, y: 0 },
    });
    expect(result).toEqual({ ok: false, code: "file_too_large" });
    expect(fixture.stored).toEqual([]);
  });
});

describe("pasteAssetBaseName", () => {
  it("keeps real file stems and replaces clipboard generic names", () => {
    expect(pasteAssetBaseName("hero.final.png", "image")).toBe("hero.final");
    for (const name of ["image.png", "blob", "123.png", ".png"]) {
      expect(pasteAssetBaseName(name, "image", "Pasted")).toBe("Pasted");
    }
    expect(pasteAssetBaseName("blob", "video")).toBe("Pasted video");
  });
});

describe("uniqueAssetName", () => {
  it("appends the first free numeric suffix per project and type", () => {
    const insert = (name: string, type: string, projectId = "prj_1") =>
      db
        .insert(assets)
        .values({
          id: `ast_${name}_${type}_${projectId}`,
          projectId,
          type,
          name,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    expect(uniqueAssetName(db, "prj_1", "scene", "yard")).toBe("yard");
    insert("yard", "scene");
    insert("yard 2", "scene");
    expect(uniqueAssetName(db, "prj_1", "scene", "yard")).toBe("yard 3");
    // 不同类型、不同项目互不占用。
    expect(uniqueAssetName(db, "prj_1", "prop", "yard")).toBe("yard");
    expect(uniqueAssetName(db, "prj_2", "scene", "yard")).toBe("yard");
  });
});
