/**
 * 候选血缘登记（D-701）：衍生候选的写入、幂等、来源校验与快照继承，以及批量血缘读模型。
 *
 * 真实依赖：内存 SQLite（跑真实迁移）+ R: 下的临时 Data Root（来源摘要要读真实文件）。
 * 不 mock 数据库：来源行的外键级联、唯一索引与事务嵌套都是被测行为。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createDb,
  mediaCandidateSources,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  storyboards,
  users,
} from "@muvka/db";
import type { MediaDerivationParams } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  listCandidateDerivations,
  recordDerivedMediaCandidate,
  recordMediaCandidate,
} from "./mediaCandidates";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-derivation";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

type Db = ReturnType<typeof makeDb>;

function writeBody(ref: string, body = ref) {
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects)
      .values({
        id,
        userId: "usr_1",
        name: id,
        intro: "",
        projectType: "comic_drama",
        artStyle: "",
        genre: "",
        episodeCount: 1,
        episodeDurationSec: 60,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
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
  return db;
}

const SNAPSHOT = JSON.stringify({ snapshotId: "snap_1", canonicalHash: "canonical-parent" });

/** 记一条父候选；`managed` 时带冻结快照与指纹。 */
function parent(
  db: Db,
  input: {
    ref?: string;
    managed?: boolean;
    projectId?: string;
    state?: "succeeded" | "failed";
  } = {},
) {
  const ref = input.ref ?? "storage/images/parent.png";
  writeBody(ref);
  return recordMediaCandidate(db, {
    projectId: input.projectId ?? "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "image",
    filePath: ref,
    state: input.state ?? "succeeded",
    ...(input.managed
      ? { generationSnapshotRef: SNAPSHOT, inputFingerprint: "fingerprint-parent" }
      : {}),
  });
}

const INPAINT: MediaDerivationParams = {
  kind: "inpaint",
  prompt: "replace the lamp",
  featherPx: 4,
  model: "mock::edit",
};

function derive(
  db: Db,
  overrides: Partial<Parameters<typeof recordDerivedMediaCandidate>[1]> & {
    parentId: string;
    parentRef?: string;
  },
) {
  const { parentId, parentRef, ...rest } = overrides;
  writeBody("storage/images/child.png");
  writeBody("storage/images/mask.png");
  return recordDerivedMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "image",
    filePath: "storage/images/child.png",
    derivation: { params: INPAINT, key: "refine:task_1" },
    sources: [
      {
        role: "base",
        sourceCandidateId: parentId,
        sourceRef: parentRef ?? "storage/images/parent.png",
      },
      { role: "mask", sourceCandidateId: null, sourceRef: "storage/images/mask.png" },
    ],
    snapshot: "parent_snapshot",
    ...rest,
  });
}

describe("recordDerivedMediaCandidate", () => {
  it("writes the candidate and ordered source rows without selecting it", () => {
    const db = makeDb();
    const base = parent(db, { managed: true });
    const result = derive(db, { parentId: base.id, prompt: "p", model: "mock::edit" });
    if ("error" in result) throw new Error(result.error);
    expect(result.reused).toBe(false);
    expect(result.candidate).toMatchObject({
      state: "succeeded",
      selected: false,
      selectedAt: null,
      derivationKind: "inpaint",
      derivationKey: "refine:task_1",
      prompt: "p",
      model: "mock::edit",
      filePath: "storage/images/child.png",
    });
    expect(JSON.parse(result.candidate.derivationParams ?? "{}")).toEqual(INPAINT);
    const sources = db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, result.candidate.id))
      .orderBy(mediaCandidateSources.ordinal)
      .all();
    expect(sources.map((s) => [s.ordinal, s.role, s.sourceCandidateId, s.sourceRef])).toEqual([
      [0, "base", base.id, "storage/images/parent.png"],
      [1, "mask", null, "storage/images/mask.png"],
    ]);
    expect(sources[0]?.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    // 父候选原样：既没被取消选中也没被改写
    expect(
      db.select().from(mediaCandidates).where(eq(mediaCandidates.id, base.id)).get(),
    ).toMatchObject({
      selected: false,
    });
  });

  it("returns reused for the same derivation key without adding rows", () => {
    const db = makeDb();
    const base = parent(db);
    const first = derive(db, { parentId: base.id });
    const second = derive(db, { parentId: base.id, prompt: "different text" });
    if ("error" in first || "error" in second) throw new Error("unexpected error");
    expect(second.reused).toBe(true);
    expect(second.candidate.id).toBe(first.candidate.id);
    expect(db.select().from(mediaCandidates).all()).toHaveLength(2);
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(2);
  });

  it("still reuses after the parent candidate was deleted, keeping a dangling source id", () => {
    const db = makeDb();
    const base = parent(db);
    const first = derive(db, { parentId: base.id });
    if ("error" in first) throw new Error(first.error);
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, base.id)).run();
    expect(derive(db, { parentId: base.id })).toMatchObject({ reused: true });
    // 删父候选不影响子候选的来源行；读模型标记来源已不存在
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(2);
    expect(
      listCandidateDerivations(db, "prj_1", [first.candidate.id]).get(first.candidate.id),
    ).toEqual({
      kind: "inpaint",
      sources: [
        { role: "base", sourceCandidateId: base.id, sourceExists: false },
        { role: "mask", sourceCandidateId: null, sourceExists: false },
      ],
    });
    // 删子候选级联删掉它自己的来源行
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, first.candidate.id)).run();
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(0);
  });

  it("rejects invalid params, mask with a candidate id, missing base, foreign or unfinished sources", () => {
    const db = makeDb();
    const base = parent(db);
    const failed = parent(db, { ref: "storage/images/failed.png", state: "failed" });
    const foreign = parent(db, { ref: "storage/images/foreign.png", projectId: "prj_2" });

    const badParams = derive(db, {
      parentId: base.id,
      derivation: { params: { ...INPAINT, featherPx: 99 } as MediaDerivationParams, key: "k:1" },
    });
    expect(badParams).toEqual({ error: "derivation_params_invalid" });
    const extraField = derive(db, {
      parentId: base.id,
      derivation: {
        params: { ...INPAINT, stray: 1 } as unknown as MediaDerivationParams,
        key: "k:2",
      },
    });
    expect(extraField).toEqual({ error: "derivation_params_invalid" });

    expect(
      derive(db, {
        parentId: base.id,
        derivation: { params: INPAINT, key: "k:3" },
        sources: [
          { role: "mask", sourceCandidateId: base.id, sourceRef: "storage/images/mask.png" },
        ],
      }),
    ).toEqual({ error: "derivation_source_invalid" });
    expect(
      derive(db, {
        parentId: base.id,
        derivation: { params: INPAINT, key: "k:4" },
        sources: [{ role: "mask", sourceCandidateId: null, sourceRef: "storage/images/mask.png" }],
      }),
    ).toEqual({ error: "derivation_source_invalid" });
    expect(
      derive(db, { parentId: foreign.id, derivation: { params: INPAINT, key: "k:5" } }),
    ).toEqual({
      error: "derivation_source_invalid",
    });
    expect(
      derive(db, { parentId: failed.id, derivation: { params: INPAINT, key: "k:6" } }),
    ).toEqual({
      error: "derivation_source_invalid",
    });
    expect(
      derive(db, {
        parentId: base.id,
        derivation: { params: INPAINT, key: "k:7" },
        mediaKind: "audio",
      }),
    ).toEqual({ error: "derivation_media_kind_mismatch" });
    expect(db.select().from(mediaCandidates).all()).toHaveLength(3);
  });

  it("inherits the parent snapshot and fingerprint, and leaves the child unmanaged when the parent has none", () => {
    const db = makeDb();
    const managed = parent(db, { managed: true });
    const plain = parent(db, { ref: "storage/images/plain.png" });
    const fromManaged = derive(db, {
      parentId: managed.id,
      derivation: { params: INPAINT, key: "k:m" },
    });
    const fromPlain = derive(db, {
      parentId: plain.id,
      parentRef: "storage/images/plain.png",
      derivation: { params: INPAINT, key: "k:p" },
    });
    const none = derive(db, {
      parentId: managed.id,
      derivation: { params: INPAINT, key: "k:n" },
      snapshot: "none",
    });
    if ("error" in fromManaged || "error" in fromPlain || "error" in none)
      throw new Error("unexpected");
    expect(fromManaged.candidate).toMatchObject({
      generationSnapshotRef: SNAPSHOT,
      inputFingerprint: "fingerprint-parent",
    });
    expect(fromPlain.candidate).toMatchObject({
      generationSnapshotRef: null,
      inputFingerprint: null,
    });
    expect(none.candidate).toMatchObject({ generationSnapshotRef: null, inputFingerprint: null });
    // parent_snapshot 需要恰好一条 base 来源
    expect(
      derive(db, {
        parentId: managed.id,
        derivation: { params: INPAINT, key: "k:x" },
        sources: [{ role: "mask", sourceCandidateId: null, sourceRef: "storage/images/mask.png" }],
      }),
    ).toEqual({ error: "derivation_source_invalid" });
  });

  it("registers audio edit derivations when the params are legal and rejects illegal ones", () => {
    const db = makeDb();
    writeBody("storage/audio/source.wav");
    writeBody("storage/audio/edited.wav");
    const source = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: "storage/audio/source.wav",
      state: "succeeded",
    });
    const audioParams = (overrides: Record<string, unknown> = {}) =>
      ({
        kind: "audio_trim",
        mode: "whole",
        editHash: "0123456789abcdef0123456789abcdef",
        spec: {
          mode: "whole",
          sourceCandidateId: source.id,
          edit: {
            segments: [{ kind: "clip", sourceCandidateId: source.id, startMs: 0, endMs: 400 }],
            speed: { kind: "factor", value: 1 },
          },
        },
        speedFactors: { whole: 1 },
        ...overrides,
      }) as unknown as MediaDerivationParams;
    const record = (params: MediaDerivationParams, key: string) =>
      recordDerivedMediaCandidate(db, {
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "audio",
        filePath: "storage/audio/edited.wav",
        derivation: { params, key },
        sources: [
          { role: "base", sourceCandidateId: source.id, sourceRef: "storage/audio/source.wav" },
        ],
        snapshot: "none",
      });

    const ok = record(audioParams(), "audio-edit:t1:whole");
    expect("error" in ok).toBe(false);
    if ("candidate" in ok)
      expect(ok.candidate).toMatchObject({ derivationKind: "audio_trim", selected: false });
    // 非法：倍率超区间、未知字段、缺 editHash 都仍是参数非法
    expect(record(audioParams({ speedFactors: { whole: 3 } }), "audio-edit:t2:whole")).toEqual({
      error: "derivation_params_invalid",
    });
    expect(record(audioParams({ stray: 1 }), "audio-edit:t3:whole")).toEqual({
      error: "derivation_params_invalid",
    });
    expect(record(audioParams({ editHash: "short" }), "audio-edit:t4:whole")).toEqual({
      error: "derivation_params_invalid",
    });
  });

  it("runs nested inside an outer transaction and rolls back with it", () => {
    const db = makeDb();
    const base = parent(db);
    expect(() =>
      db.transaction((tx) => {
        const nested = derive(tx as unknown as Db, { parentId: base.id });
        expect("error" in nested).toBe(false);
        throw new Error("outer failure");
      }),
    ).toThrow("outer failure");
    expect(db.select().from(mediaCandidates).all()).toHaveLength(1);
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(0);
  });
});

describe("listCandidateDerivations", () => {
  it("returns lineage only for derived candidates and batches in one call", () => {
    const db = makeDb();
    const base = parent(db);
    const child = derive(db, { parentId: base.id });
    if ("error" in child) throw new Error(child.error);
    const map = listCandidateDerivations(db, "prj_1", [base.id, child.candidate.id]);
    expect([...map.keys()]).toEqual([child.candidate.id]);
    expect(map.get(child.candidate.id)).toEqual({
      kind: "inpaint",
      sources: [
        { role: "base", sourceCandidateId: base.id, sourceExists: true },
        { role: "mask", sourceCandidateId: null, sourceExists: false },
      ],
    });
    expect(listCandidateDerivations(db, "prj_2", [child.candidate.id]).size).toBe(0);
    expect(listCandidateDerivations(db, "prj_1", []).size).toBe(0);
  });
});
