/**
 * 图像精修 worker（D-707）：真实 ffmpeg 像素工具 + 内存库 + mock 派发（不访问任何供应商）。
 * 本机没有 ffmpeg 时整组跳过。临时目录只放 R: 或 CALLIOPE_TEMP_ROOT。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assets,
  createDb,
  materializeForProvider,
  mediaCandidateSources,
  mediaCandidates,
  projects,
  runMigrations,
  tasks,
  users,
} from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type RawImage, decodeImageRaw, detectFfmpeg, encodeRawImagePng } from "./ffmpeg";
import {
  type ImageRefinementDeps,
  type ImageRefinementProvider,
  runImageRefinement,
} from "./imageRefinementWorker";
import { mediaCandidateBodyHash, recordMediaCandidate } from "./mediaCandidates";
import { storeBytes } from "./storage";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-refine-worker";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) process.env.MUVKA_DATA_DIR = undefined;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const ffmpegAvailable = (await detectFfmpeg()).available;
const maybe = ffmpegAvailable ? describe : describe.skip;

const W = 64;
const H = 48;

function image(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number],
) {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fill(x, y);
      const i = (y * width + x) * 3;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  return { width, height, channels: 3 as const, data };
}

const source = () => image(W, H, (x, y) => [(x * 4) & 255, (y * 5) & 255, (x + y) & 255]);
const generated = (w = W, h = H) => image(w, h, () => [250, 10, 10]);
/** 蒙版：中间 20x16 的白色矩形为编辑区。 */
const maskImage = () =>
  image(W, H, (x, y) => (x >= 20 && x < 40 && y >= 16 && y < 32 ? [255, 255, 255] : [0, 0, 0]));
const inEdit = (x: number, y: number) => x >= 20 && x < 40 && y >= 16 && y < 32;

type Mode = "inpaint" | "mark_edit" | "view_relight";

const LIGHTING = {
  version: 1 as const,
  preset: "soft_daylight" as const,
  key: { direction: "front_left" as const, height: "high" as const, quality: "soft" as const },
  rim: null,
  colorTempK: 5600 as const,
  contrast: "low" as const,
};

async function setup(options: { snapshot?: boolean } = {}) {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      generationState: "idle",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const sourceRef = storeBytesFrom(db, await pngBytes(source()));
  const parent = recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "asset",
    targetId: "ast_1",
    mediaKind: "image",
    filePath: sourceRef,
    state: "succeeded",
    generationSnapshotRef: options.snapshot
      ? JSON.stringify({ snapshotId: "snap_1", canonicalHash: "hash-a" })
      : null,
    inputFingerprint: options.snapshot ? "fp-a" : null,
    select: false,
  });
  return { db, sourceRef, parentId: parent.id };
}

async function pngBytes(raw: RawImage): Promise<Buffer> {
  const path = join(tempBase, `b-${Math.random().toString(36).slice(2)}.png`);
  await encodeRawImagePng(raw, path);
  const bytes = readFileSync(path);
  rmSync(path, { force: true });
  return bytes;
}

function storeBytesFrom(db: ReturnType<typeof createDb>, bytes: Buffer): string {
  return storeBytes(db, bytes, "images", "image/png");
}

let taskCounter = 0;

function insertTask(
  db: ReturnType<typeof createDb>,
  refine: Record<string, unknown>,
  diagnostics?: Record<string, unknown>,
) {
  taskCounter += 1;
  const id = `tsk_${taskCounter}`;
  db.insert(tasks)
    .values({
      id,
      projectId: "prj_1",
      type: "image_refinement",
      relatedObject: { kind: "asset", id: "ast_1" },
      model: "mock::edit-1",
      payload: { refine, ...(diagnostics ? { outputDiagnostics: diagnostics } : {}) },
      createdAt: 1,
    })
    .run();
  const row = db.select().from(tasks).where(eq(tasks.id, id)).get();
  if (!row) throw new Error("task row missing");
  return row;
}

function provider(referenceLimit = 2): ImageRefinementProvider {
  return {
    providerId: "mock",
    modelName: "edit-1",
    referenceLimit,
    releasesSlotAfterSubmit: true,
  };
}

function makeDeps(
  db: ReturnType<typeof createDb>,
  result: () => Promise<string>,
  referenceLimit = 2,
): ImageRefinementDeps & {
  dispatch: ReturnType<typeof vi.fn>;
  assessCandidate: ReturnType<typeof vi.fn>;
} {
  return {
    resolveProvider: () => provider(referenceLimit),
    dispatch: vi.fn(async (input: { onAccepted: (id: string) => void }) => {
      input.onAccepted("remote-1");
      return result();
    }),
    assessCandidate: vi.fn(async () => undefined),
  } as never;
}

const candidates = (db: ReturnType<typeof createDb>) =>
  db.select().from(mediaCandidates).where(eq(mediaCandidates.targetId, "ast_1")).all();

maybe("D-707 runImageRefinement", () => {
  it("局部重绘：编辑区外逐像素等于源图，登记未选中的 inpaint 候选，目标状态不变", async () => {
    const { db, sourceRef, parentId } = await setup();
    const maskRef = storeBytesFrom(db, await pngBytes(maskImage()));
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(db, {
      mode: "inpaint",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: mediaCandidateBodyHash({ filePath: sourceRef }),
      width: W,
      height: H,
      maskRef,
      prompt: "a red hat",
      featherPx: 0,
    });
    const deps = makeDeps(db, async () => genRef);
    const release = vi.fn();

    await runImageRefinement(db, task, undefined, release, deps);

    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    const call = deps.dispatch.mock.calls[0]?.[0];
    expect(call.requestRef).toBe(`image-refine:${task.id}`);
    expect(call.intent.material).toEqual([
      { role: "edit_source", value: sourceRef },
      { role: "edit_mask", value: maskRef },
    ]);
    expect(call.intent.content.text).toContain("Only change the masked region");
    expect(release).toHaveBeenCalledTimes(1);

    const created = candidates(db).filter((row) => row.derivationKey === `refine:${task.id}`);
    expect(created).toHaveLength(1);
    const child = created[0];
    expect(child).toMatchObject({
      derivationKind: "inpaint",
      state: "succeeded",
      selected: false,
      model: "edit-1",
    });
    const roles = db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, child?.id ?? ""))
      .all()
      .map((row) => [row.role, row.sourceRef]);
    expect(roles).toEqual([
      ["base", sourceRef],
      ["mask", maskRef],
    ]);

    // 逐像素：编辑区外 = 源图，编辑区内 = 生成图
    const out = await decodeImageRaw(materializeForProvider(child?.filePath ?? ""), {
      pixFmt: "rgb24",
    });
    const src = source();
    for (let y = 0; y < H; y += 1)
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 3;
        const expected = inEdit(x, y)
          ? [250, 10, 10]
          : [src.data[i], src.data[i + 1], src.data[i + 2]];
        expect([out.data[i], out.data[i + 1], out.data[i + 2]]).toEqual(expected);
      }

    // 目标状态与既有选中都不动
    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generationState).toBe(
      "idle",
    );
    expect(candidates(db).filter((row) => row.selected)).toHaveLength(0);
  });

  it("已登记同键候选：直接成功，不再派发也不重复登记", async () => {
    const { db, sourceRef, parentId } = await setup();
    const maskRef = storeBytesFrom(db, await pngBytes(maskImage()));
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(db, {
      mode: "inpaint",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      maskRef,
      prompt: "p",
      featherPx: 0,
    });
    const deps = makeDeps(db, async () => genRef);
    await runImageRefinement(db, task, undefined, () => undefined, deps);
    await runImageRefinement(db, task, undefined, () => undefined, deps);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(candidates(db).filter((row) => row.derivationKey === `refine:${task.id}`)).toHaveLength(
      1,
    );
  });

  it("重启续跑：produced 且结果文件在时只重做本地合成与登记，绝不重新派发", async () => {
    const { db, sourceRef, parentId } = await setup();
    const maskRef = storeBytesFrom(db, await pngBytes(maskImage()));
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(
      db,
      {
        mode: "inpaint",
        sourceCandidateId: parentId,
        sourceRef,
        sourceSha256: null,
        width: W,
        height: H,
        maskRef,
        prompt: "p",
        featherPx: 0,
      },
      { imageDispatch: { phase: "produced", resultRef: genRef } },
    );
    const deps = makeDeps(db, async () => {
      throw new Error("must not dispatch");
    });
    await runImageRefinement(db, task, undefined, () => undefined, deps);
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(candidates(db).filter((row) => row.derivationKey === `refine:${task.id}`)).toHaveLength(
      1,
    );
  });

  it("dispatching 之后回收：抛不可重试的 image_result_pending，不派发也不登记", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(
      db,
      {
        mode: "view_relight",
        sourceCandidateId: parentId,
        sourceRef,
        sourceSha256: null,
        width: W,
        height: H,
        lighting: LIGHTING,
      },
      { imageDispatch: { phase: "dispatching" } },
    );
    const deps = makeDeps(db, async () => sourceRef);
    await expect(
      runImageRefinement(db, task, undefined, () => undefined, deps),
    ).rejects.toMatchObject({
      code: "image_result_pending",
      retry: { retry: false },
    });
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(candidates(db).filter((row) => row.derivationKey)).toHaveLength(0);
  });

  it("来源摘要变化：refine_source_changed，不派发", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      mode: "view_relight",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: "0".repeat(64),
      width: W,
      height: H,
      lighting: LIGHTING,
    });
    const deps = makeDeps(db, async () => sourceRef);
    await expect(
      runImageRefinement(db, task, undefined, () => undefined, deps),
    ).rejects.toMatchObject({
      code: "refine_source_changed",
      retry: { retry: false },
    });
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it("结果几何超差：refine_result_geometry_mismatch，不登记候选，目标状态不变", async () => {
    const { db, sourceRef, parentId } = await setup();
    const maskRef = storeBytesFrom(db, await pngBytes(maskImage()));
    const wide = storeBytesFrom(db, await pngBytes(generated(64, 16)));
    const task = insertTask(db, {
      mode: "inpaint",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      maskRef,
      prompt: "p",
      featherPx: 0,
    });
    const deps = makeDeps(db, async () => wide);
    await expect(
      runImageRefinement(db, task, undefined, () => undefined, deps),
    ).rejects.toMatchObject({
      code: "refine_result_geometry_mismatch",
      retry: { retry: false },
    });
    expect(candidates(db).filter((row) => row.derivationKey)).toHaveLength(0);
    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generationState).toBe(
      "idle",
    );
  });

  it("标记重绘：首张参考是标注图，参考上限 >= 2 时追加原图，登记 markup 来源", async () => {
    const { db, sourceRef, parentId } = await setup();
    // 标记层以不透明 PNG 代替（解码为 rgba 后 alpha=255）；透明度合成由 overlayRgba 的单测覆盖
    const redBlock = image(W, H, (x, y) => (x < 8 && y < 8 ? [255, 0, 0] : [0, 0, 0]));
    const markupRef = storeBytesFrom(db, await pngBytes(redBlock));
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(db, {
      mode: "mark_edit",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      markupOverlayRef: markupRef,
      instruction: "make the hat blue",
    });
    const deps = makeDeps(db, async () => genRef, 2);
    await runImageRefinement(db, task, undefined, () => undefined, deps);

    const call = deps.dispatch.mock.calls[0]?.[0];
    expect(call.intent.material).toHaveLength(2);
    expect(call.intent.material[0].role).toBe("identity_ref");
    expect(call.intent.material[0].value).not.toBe(sourceRef);
    expect(call.intent.material[1]).toEqual({ role: "identity_ref", value: sourceRef });
    expect(call.intent.content.text).toContain("Picture 2 is the original image");
    const child = candidates(db).find((row) => row.derivationKey === `refine:${task.id}`);
    const roles = db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, child?.id ?? ""))
      .all()
      .map((row) => row.role);
    expect(roles).toEqual(["base", "markup"]);
    expect(child?.derivationKind).toBe("mark_edit");
  });

  it("标记重绘参考上限为 1：只送标注图；无标记时只送原图；光影重生成送原图", async () => {
    const { db, sourceRef, parentId } = await setup();
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const markupRef = storeBytesFrom(
      db,
      await pngBytes(image(W, H, (x, y) => (x < 8 && y < 8 ? [255, 0, 0] : [0, 0, 0]))),
    );
    const base = {
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
    };

    const limited = makeDeps(db, async () => genRef, 1);
    await runImageRefinement(
      db,
      insertTask(db, { ...base, mode: "mark_edit", markupOverlayRef: markupRef, instruction: "x" }),
      undefined,
      () => undefined,
      limited,
    );
    expect(limited.dispatch.mock.calls[0]?.[0].intent.material).toHaveLength(1);
    expect(limited.dispatch.mock.calls[0]?.[0].intent.content.text).not.toContain("Picture 2");

    const plain = makeDeps(db, async () => genRef);
    await runImageRefinement(
      db,
      insertTask(db, { ...base, mode: "mark_edit", instruction: "x" }),
      undefined,
      () => undefined,
      plain,
    );
    expect(plain.dispatch.mock.calls[0]?.[0].intent.material).toEqual([
      { role: "identity_ref", value: sourceRef },
    ]);

    const relight = makeDeps(db, async () => genRef);
    await runImageRefinement(
      db,
      insertTask(db, { ...base, mode: "view_relight", lighting: LIGHTING }),
      undefined,
      () => undefined,
      relight,
    );
    expect(relight.dispatch.mock.calls[0]?.[0].intent.material).toEqual([
      { role: "identity_ref", value: sourceRef },
    ]);
    expect(relight.dispatch.mock.calls[0]?.[0].intent.content.text).toContain(
      "Relight the reference image",
    );
  });

  it("受管父候选：子候选继承快照并交给连续性评估，但永远不自动选中", async () => {
    const { db, sourceRef, parentId } = await setup({ snapshot: true });
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(db, {
      mode: "view_relight",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      lighting: LIGHTING,
    });
    const deps = makeDeps(db, async () => genRef);
    await runImageRefinement(db, task, undefined, () => undefined, deps);
    const child = candidates(db).find((row) => row.derivationKey === `refine:${task.id}`);
    expect(child?.generationSnapshotRef).toContain("snap_1");
    expect(child?.selected).toBe(false);
    expect(deps.assessCandidate).toHaveBeenCalledTimes(1);
    expect(deps.assessCandidate.mock.calls[0]?.[0]).toMatchObject({ candidateId: child?.id });
  });

  it("评估失败不让已完成的精修失败", async () => {
    const { db, sourceRef, parentId } = await setup({ snapshot: true });
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const task = insertTask(db, {
      mode: "view_relight",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      lighting: LIGHTING,
    });
    const deps = makeDeps(db, async () => genRef);
    deps.assessCandidate.mockRejectedValueOnce(new Error("vision down"));
    await expect(
      runImageRefinement(db, task, undefined, () => undefined, deps),
    ).resolves.toBeUndefined();
    expect(candidates(db).filter((row) => row.derivationKey === `refine:${task.id}`)).toHaveLength(
      1,
    );
  });

  it("取消：派发后中止不登记候选，原样抛出中止错误", async () => {
    const { db, sourceRef, parentId } = await setup();
    const genRef = storeBytesFrom(db, await pngBytes(generated()));
    const controller = new AbortController();
    const task = insertTask(db, {
      mode: "view_relight",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      lighting: LIGHTING,
    });
    const deps = makeDeps(db, async () => {
      controller.abort();
      return genRef;
    });
    await expect(
      runImageRefinement(db, task, controller.signal, () => undefined, deps),
    ).rejects.toBeDefined();
    expect(candidates(db).filter((row) => row.derivationKey)).toHaveLength(0);
    // 受理事实已持久化：之后的回收只会续跑本地步骤，不会重新派发
    const row = db
      .select({ payload: tasks.payload })
      .from(tasks)
      .where(and(eq(tasks.id, task.id)))
      .get();
    expect(
      (row?.payload.outputDiagnostics as { imageDispatch: { phase: string } }).imageDispatch.phase,
    ).toBe("produced");
  });

  it("派发受理后失败：不可重试的 image_result_pending，不登记候选", async () => {
    const { db, sourceRef, parentId } = await setup();
    const task = insertTask(db, {
      mode: "view_relight",
      sourceCandidateId: parentId,
      sourceRef,
      sourceSha256: null,
      width: W,
      height: H,
      lighting: LIGHTING,
    });
    const deps = makeDeps(db, async () => {
      throw new Error("download failed");
    });
    await expect(
      runImageRefinement(db, task, undefined, () => undefined, deps),
    ).rejects.toMatchObject({
      code: "image_result_pending",
      retry: { retry: false },
    });
    expect(candidates(db).filter((row) => row.derivationKey)).toHaveLength(0);
  });
});
