/**
 * 宫格切分 worker（D-711）：真实 ffmpeg 裁切 + 内存库，不调模型。
 * 本机没有 ffmpeg 时整组跳过。临时目录只放 R: 或 CALLIOPE_TEMP_ROOT。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  materializeForProvider,
  mediaCandidateSources,
  mediaCandidates,
  projects,
  runMigrations,
  storyboards,
  tasks,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { type RawImage, decodeImageRaw, detectFfmpeg, encodeRawImagePng } from "./ffmpeg";
import { runImageGridSplit } from "./imageGridSplitWorker";
import { mediaCandidateBodyHash, recordMediaCandidate } from "./mediaCandidates";
import { storeBytes } from "./storage";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-grid-worker";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) process.env.MUVKA_DATA_DIR = undefined;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const maybe = (await detectFfmpeg()).available ? describe : describe.skip;

const W = 128;
const H = 96;
/** 四个象限四种纯色：左上红、右上绿、左下蓝、右下白。 */
const QUADRANT: Record<string, [number, number, number]> = {
  "0:0": [255, 0, 0],
  "0:1": [0, 255, 0],
  "1:0": [0, 0, 255],
  "1:1": [255, 255, 255],
};

function sheet(): RawImage {
  const data = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1)
    for (let x = 0; x < W; x += 1) {
      const [r, g, b] = QUADRANT[`${y < H / 2 ? 0 : 1}:${x < W / 2 ? 0 : 1}`] ?? [0, 0, 0];
      const i = (y * W + x) * 3;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  return { width: W, height: H, channels: 3, data };
}

async function storeSheet(db: ReturnType<typeof createDb>): Promise<string> {
  const path = join(tempBase, `sheet-${Math.random().toString(36).slice(2)}.png`);
  await encodeRawImagePng(sheet(), path);
  const ref = storeBytes(db, readFileSync(path), "images", "image/png");
  rmSync(path, { force: true });
  return ref;
}

const LAYOUT = {
  rows: 2,
  cols: 2,
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  gutter: { x: 0, y: 0 },
  insetPx: 0,
};

async function setup() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        createdAt: 1,
        updatedAt: 1,
      },
      { id: "ast_2", projectId: "prj_1", type: "prop", name: "Sword", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      scriptEpisodeId: null,
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      visualPrompt: "p",
      videoDesc: {},
      relatedAssetIds: [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const sourceRef = await storeSheet(db);
  const parent = recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "asset",
    targetId: "ast_1",
    mediaKind: "image",
    filePath: sourceRef,
    state: "succeeded",
    select: false,
  });
  return { db, sourceRef, parentId: parent.id };
}

let counter = 0;
function insertTask(
  db: ReturnType<typeof createDb>,
  gridSplit: Record<string, unknown>,
): ReturnType<typeof readTask> {
  counter += 1;
  const id = `tsk_g${counter}`;
  db.insert(tasks)
    .values({
      id,
      projectId: "prj_1",
      type: "image_grid_split",
      relatedObject: { kind: "asset", id: "ast_1" },
      payload: { gridSplit },
      createdAt: 1,
    })
    .run();
  return readTask(db, id);
}

function readTask(db: ReturnType<typeof createDb>, id: string) {
  const row = db.select().from(tasks).where(eq(tasks.id, id)).get();
  if (!row) throw new Error("task row missing");
  return row;
}

const derived = (db: ReturnType<typeof createDb>) =>
  db
    .select()
    .from(mediaCandidates)
    .all()
    .filter((row) => row.derivationKind === "grid_split");

async function pixelAt(ref: string | null, x: number, y: number) {
  const raw = await decodeImageRaw(materializeForProvider(ref ?? ""), { pixFmt: "rgb24" });
  const i = (y * raw.width + x) * 3;
  return [raw.data[i], raw.data[i + 1], raw.data[i + 2]];
}

maybe("D-711 runImageGridSplit", () => {
  it("每个被指派的格子恰好多一条 grid_split 候选，字节是对应象限，来源为 base 父候选", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: mediaCandidateBodyHash({ filePath: sourceRef }),
      layout: LAYOUT,
      actorId: "usr_1",
      assignments: [
        { cell: { row: 0, col: 0 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
        { cell: { row: 0, col: 1 }, destination: { kind: "storyboard", id: "sb_1" }, adopt: false },
        {
          cell: { row: 1, col: 1 },
          destination: {
            kind: "new_derived",
            baseAssetId: "ast_1",
            derivedKind: "expression",
            name: "smile",
          },
          adopt: false,
        },
      ],
    });

    await runImageGridSplit(db, task, undefined);

    const rows = derived(db);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.selected === false && row.state === "succeeded")).toBe(true);
    expect(rows.map((row) => row.derivationKey).sort()).toEqual([
      `grid:${task.id}:r0c0`,
      `grid:${task.id}:r0c1`,
      `grid:${task.id}:r1c1`,
    ]);
    const byKey = new Map(rows.map((row) => [row.derivationKey, row]));
    expect(await pixelAt(byKey.get(`grid:${task.id}:r0c0`)?.filePath ?? null, 5, 5)).toEqual([
      255, 0, 0,
    ]);
    expect(await pixelAt(byKey.get(`grid:${task.id}:r0c1`)?.filePath ?? null, 5, 5)).toEqual([
      0, 255, 0,
    ]);
    expect(await pixelAt(byKey.get(`grid:${task.id}:r1c1`)?.filePath ?? null, 5, 5)).toEqual([
      255, 255, 255,
    ]);

    const first = byKey.get(`grid:${task.id}:r0c0`);
    expect(first).toMatchObject({ targetKind: "asset", targetId: "ast_2" });
    const sources = db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, first?.id ?? ""))
      .all();
    expect(sources).toMatchObject([{ role: "base", sourceCandidateId: parentId, sourceRef }]);

    // new_derived 创建了衍生行，候选挂在它上面
    const row = db.select().from(derivedAssets).all();
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ baseAssetId: "ast_1", kind: "expression", name: "smile" });
    expect(byKey.get(`grid:${task.id}:r1c1`)).toMatchObject({
      targetKind: "derived_asset",
      targetId: row[0]?.id,
    });
  });

  it("adopt 的格子以确认方式选中并投影到目标，未勾选的不选中", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      actorId: "usr_1",
      assignments: [
        { cell: { row: 0, col: 0 }, destination: { kind: "asset", id: "ast_2" }, adopt: true },
        { cell: { row: 1, col: 0 }, destination: { kind: "storyboard", id: "sb_1" }, adopt: false },
      ],
    });
    await runImageGridSplit(db, task, undefined);
    const rows = derived(db);
    const adopted = rows.find((row) => row.targetId === "ast_2");
    const kept = rows.find((row) => row.targetId === "sb_1");
    expect(adopted?.selected).toBe(true);
    expect(kept?.selected).toBe(false);
    expect(db.select().from(assets).where(eq(assets.id, "ast_2")).get()?.generatedImagePath).toBe(
      adopted?.filePath,
    );
  });

  it("重放不重复登记，也不重复创建衍生行", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      assignments: [
        {
          cell: { row: 0, col: 0 },
          destination: {
            kind: "new_derived",
            baseAssetId: "ast_1",
            derivedKind: "pose",
            name: "front",
          },
          adopt: true,
        },
        { cell: { row: 1, col: 1 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
      ],
    });
    await runImageGridSplit(db, task, undefined);
    await runImageGridSplit(db, readTask(db, task.id), undefined);
    expect(derived(db)).toHaveLength(2);
    expect(db.select().from(derivedAssets).all()).toHaveLength(1);
  });

  it("目标中途不存在只影响该格：其余格照常登记并记诊断，任务成功", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      assignments: [
        {
          cell: { row: 0, col: 0 },
          destination: { kind: "derived_asset", id: "das_gone" },
          adopt: false,
        },
        { cell: { row: 1, col: 0 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
      ],
    });
    await runImageGridSplit(db, task, undefined);
    expect(derived(db)).toHaveLength(1);
    const diagnostics = readTask(db, task.id).payload.outputDiagnostics as {
      gridSplit: { destinationMissing: unknown[] };
    };
    expect(diagnostics.gridSplit.destinationMissing).toEqual([{ row: 0, col: 0 }]);
  });

  it("全部格子都没产出：grid_split_no_output，不可重试", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      assignments: [
        { cell: { row: 0, col: 0 }, destination: { kind: "asset", id: "ast_gone" }, adopt: false },
      ],
    });
    await expect(runImageGridSplit(db, task, undefined)).rejects.toMatchObject({
      code: "grid_split_no_output",
      retry: { retry: false },
    });
    expect(derived(db)).toHaveLength(0);
  });

  it("来源摘要变化 refine_source_changed；格子过小 grid_cell_too_small；越界格 grid_assignment_invalid", async () => {
    const { db, sourceRef, parentId } = await setup();
    const base = {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      assignments: [
        { cell: { row: 0, col: 0 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
      ],
    };
    await expect(
      runImageGridSplit(db, insertTask(db, { ...base, sourceSha256: "0".repeat(64) }), undefined),
    ).rejects.toMatchObject({ code: "refine_source_changed" });
    await expect(
      runImageGridSplit(
        db,
        insertTask(db, { ...base, layout: { ...LAYOUT, rows: 6, cols: 6 } }),
        undefined,
      ),
    ).rejects.toMatchObject({ code: "grid_cell_too_small" });
    await expect(
      runImageGridSplit(
        db,
        insertTask(db, {
          ...base,
          assignments: [
            { cell: { row: 5, col: 5 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
          ],
        }),
        undefined,
      ),
    ).rejects.toMatchObject({ code: "grid_assignment_invalid" });
    expect(derived(db)).toHaveLength(0);
  });

  it("取消：已中止的任务不登记任何格子", async () => {
    const { db, sourceRef, parentId } = await setup();
    const controller = new AbortController();
    controller.abort();
    const task = insertTask(db, {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      layout: LAYOUT,
      assignments: [
        { cell: { row: 0, col: 0 }, destination: { kind: "asset", id: "ast_2" }, adopt: false },
      ],
    });
    await expect(runImageGridSplit(db, task, controller.signal)).rejects.toBeDefined();
    expect(derived(db)).toHaveLength(0);
  });
});
