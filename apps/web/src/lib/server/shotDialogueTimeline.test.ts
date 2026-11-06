/**
 * 镜头对白时间轴（D-1219）：逐句候选带 id 的读取、指纹的可选 `edit` 字段、预混到句轴任务 id 的唯一解析，
 * 以及分镜音频候选的 `audioRole` / `audioEditMode` 读模型。
 */
import { join } from "node:path";
import { createDb, mediaCandidates, runMigrations } from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  type ShotDialogueLineFact,
  TTS_LINE_FINGERPRINT_PREFIX,
  dialogueTaskIdOfMix,
  encodeTtsLineFingerprint,
  listStoryboardAudioRoles,
  loadShotDialogueLineCandidates,
  loadShotDialogueLines,
} from "./shotDialogueTimeline";

type Db = ReturnType<typeof makeDb>;

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

const fact = (over: Partial<ShotDialogueLineFact> = {}): ShotDialogueLineFact => ({
  taskId: "tsk_a",
  lineId: "l1",
  speaker: "A",
  text: "你好",
  voiceProfileId: "vp_1",
  anchorSha256: "sha",
  anchorTranscript: "anchor",
  model: "tts-m",
  startMs: 0,
  endMs: 1000,
  ...over,
});

let counter = 0;
function candidate(
  db: Db,
  row: {
    fingerprint?: string | null;
    selected?: boolean;
    state?: string;
    derivationKind?: string | null;
    derivationKey?: string | null;
    filePath?: string | null;
    storyboardId?: string;
    createdAt?: number;
  },
) {
  const id = `mcd_${++counter}`;
  db.insert(mediaCandidates)
    .values({
      id,
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: row.storyboardId ?? "sb_1",
      mediaKind: "audio",
      filePath: row.filePath === undefined ? `storage/audio/${id}.wav` : row.filePath,
      state: row.state ?? "succeeded",
      selected: row.selected ?? false,
      inputFingerprint: row.fingerprint ?? null,
      derivationKind: row.derivationKind ?? null,
      derivationKey: row.derivationKey ?? null,
      createdAt: row.createdAt ?? counter,
    })
    .run();
  return id;
}

describe("loadShotDialogueLineCandidates", () => {
  it("返回候选 id 与文件，按起始时刻排序；loadShotDialogueLines 是它的投影", () => {
    const db = makeDb();
    const second = candidate(db, {
      fingerprint: encodeTtsLineFingerprint(fact({ lineId: "l2", startMs: 1200, endMs: 2000 })),
    });
    const first = candidate(db, {
      fingerprint: encodeTtsLineFingerprint(fact({ lineId: "l1", startMs: 0, endMs: 1000 })),
    });
    candidate(db, {
      fingerprint: encodeTtsLineFingerprint(fact({ taskId: "tsk_other", lineId: "l1" })),
    });
    candidate(db, { fingerprint: "tts-premix:tsk_a", selected: true });

    const withIds = loadShotDialogueLineCandidates(db, "prj_1", "sb_1", "tsk_a");
    expect(withIds.map((item) => [item.fact.lineId, item.candidateId])).toEqual([
      ["l1", first],
      ["l2", second],
    ]);
    expect(withIds[0]?.filePath).toBe(`storage/audio/${first}.wav`);
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toEqual(withIds.map((item) => item.fact));
    expect(loadShotDialogueLines(db, "prj_1", "sb_1", "tsk_a")).toEqual(
      withIds.map((item) => item.fact),
    );
  });

  it("同一句有多条候选时取最新一条的候选 id", () => {
    const db = makeDb();
    candidate(db, { fingerprint: encodeTtsLineFingerprint(fact()), createdAt: 1 });
    const newer = candidate(db, {
      fingerprint: encodeTtsLineFingerprint(fact({ text: "重录" })),
      createdAt: 2,
    });
    const rows = loadShotDialogueLineCandidates(db, "prj_1", "sb_1", "tsk_a");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ candidateId: newer, fact: { text: "重录" } });
  });

  it("没有可核实的预混关联且未给任务 id 时返回空数组", () => {
    const db = makeDb();
    candidate(db, { fingerprint: encodeTtsLineFingerprint(fact()) });
    expect(loadShotDialogueLineCandidates(db, "prj_1", "sb_1")).toEqual([]);
  });
});

describe("逐句指纹的 edit 字段", () => {
  it("未编辑句不写 edit 键；被编辑句的 edit 放在字段序末尾，旧解码仍可读", () => {
    const plain = encodeTtsLineFingerprint(fact());
    expect(JSON.parse(plain.slice(TTS_LINE_FINGERPRINT_PREFIX.length))).not.toHaveProperty("edit");

    const edited = encodeTtsLineFingerprint(fact({ edit: { editHash: "h1" } }));
    const raw = JSON.parse(edited.slice(TTS_LINE_FINGERPRINT_PREFIX.length)) as Record<
      string,
      unknown
    >;
    expect(Object.keys(raw).at(-1)).toBe("edit");
    expect(raw.edit).toEqual({ editHash: "h1" });
    // 旧解码只校验必需字段，新增的可选键不影响。
    for (const key of ["taskId", "lineId", "speaker", "text", "voiceProfileId", "model"]) {
      expect(typeof raw[key]).toBe("string");
    }
    expect(typeof raw.startMs).toBe("number");

    const db = makeDb();
    candidate(db, { fingerprint: edited });
    candidate(db, { fingerprint: "tts-premix:tsk_a", selected: true });
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")[0]?.edit).toEqual({ editHash: "h1" });
  });
});

describe("dialogueTaskIdOfMix", () => {
  const row = (over: {
    inputFingerprint?: string | null;
    derivationKind?: string | null;
    derivationKey?: string | null;
  }) => ({ inputFingerprint: null, derivationKind: null, derivationKey: null, ...over });

  it("tts-premix 指纹与 audio-edit:<taskId>:mix 键各返回任务 id", () => {
    expect(dialogueTaskIdOfMix(row({ inputFingerprint: "tts-premix:tsk_a" }))).toBe("tsk_a");
    for (const kind of ["audio_trim", "audio_splice", "audio_speed"]) {
      expect(
        dialogueTaskIdOfMix(row({ derivationKind: kind, derivationKey: "audio-edit:tsk_b:mix" })),
      ).toBe("tsk_b");
    }
  });

  it(":whole、非音频衍生、空前缀与其他键返回 null", () => {
    expect(
      dialogueTaskIdOfMix(
        row({ derivationKind: "audio_trim", derivationKey: "audio-edit:tsk_b:whole" }),
      ),
    ).toBeNull();
    expect(
      dialogueTaskIdOfMix(
        row({ derivationKind: "image_edit", derivationKey: "audio-edit:tsk_b:mix" }),
      ),
    ).toBeNull();
    expect(dialogueTaskIdOfMix(row({ inputFingerprint: "tts-premix:" }))).toBeNull();
    expect(
      dialogueTaskIdOfMix(row({ derivationKind: "audio_trim", derivationKey: "other:tsk_b:mix" })),
    ).toBeNull();
    expect(dialogueTaskIdOfMix(row({}))).toBeNull();
    expect(dialogueTaskIdOfMix(row({ inputFingerprint: "tts-line:{}" }))).toBeNull();
  });
});

describe("选中剪辑预混后句轴随之切换", () => {
  it("剪辑预混的句轴来自剪辑任务写的逐句指纹；选中整段结果句轴为空；改选回原预混还原", () => {
    const db = makeDb();
    candidate(db, {
      fingerprint: encodeTtsLineFingerprint(fact({ taskId: "tsk_a", startMs: 0, endMs: 1000 })),
    });
    candidate(db, {
      fingerprint: encodeTtsLineFingerprint(
        fact({ taskId: "tsk_edit", startMs: 100, endMs: 700, edit: { editHash: "h" } }),
      ),
    });
    const source = candidate(db, { fingerprint: "tts-premix:tsk_a", selected: true });
    const mix = candidate(db, {
      derivationKind: "audio_trim",
      derivationKey: "audio-edit:tsk_edit:mix",
    });
    const whole = candidate(db, {
      derivationKind: "audio_trim",
      derivationKey: "audio-edit:tsk_edit:whole",
    });
    const choose = (id: string) => {
      db.update(mediaCandidates).set({ selected: false }).run();
      db.update(mediaCandidates).set({ selected: true }).where(eq(mediaCandidates.id, id)).run();
      return loadShotDialogueLines(db, "prj_1", "sb_1").map((line) => [line.startMs, line.endMs]);
    };
    expect(choose(mix)).toEqual([[100, 700]]);
    expect(choose(whole)).toEqual([]);
    expect(choose(source)).toEqual([[0, 1000]]);
  });
});

describe("listStoryboardAudioRoles", () => {
  it("逐句行是 line，预混是 mix；有句轴为 lines，无句轴为 whole，不可编辑为 null", () => {
    const db = makeDb();
    const line = candidate(db, { fingerprint: encodeTtsLineFingerprint(fact()) });
    const premix = candidate(db, { fingerprint: "tts-premix:tsk_a", selected: true });
    const editedMix = candidate(db, {
      derivationKind: "audio_speed",
      derivationKey: "audio-edit:tsk_a:mix",
    });
    const orphanPremix = candidate(db, { fingerprint: "tts-premix:tsk_none" });
    const wholeEdit = candidate(db, {
      derivationKind: "audio_trim",
      derivationKey: "audio-edit:tsk_w:whole",
    });
    const legacy = candidate(db, { fingerprint: null });
    const failed = candidate(db, { fingerprint: "tts-premix:tsk_a", state: "failed" });
    const otherBoard = candidate(db, { storyboardId: "sb_2", fingerprint: "tts-premix:tsk_a" });

    const roles = listStoryboardAudioRoles(db, "prj_1", "sb_1");
    expect(roles.get(line)).toEqual({ audioRole: "line", audioEditMode: null });
    expect(roles.get(premix)).toEqual({ audioRole: "mix", audioEditMode: "lines" });
    expect(roles.get(editedMix)).toEqual({ audioRole: "mix", audioEditMode: "lines" });
    expect(roles.get(orphanPremix)).toEqual({ audioRole: "mix", audioEditMode: "whole" });
    expect(roles.get(wholeEdit)).toEqual({ audioRole: "mix", audioEditMode: "whole" });
    expect(roles.get(legacy)).toEqual({ audioRole: "mix", audioEditMode: "whole" });
    expect(roles.get(failed)).toEqual({ audioRole: "mix", audioEditMode: null });
    expect(roles.has(otherBoard)).toBe(false);
  });
});
