/**
 * 配音剪辑路由（D-1220）：提交（`audio-edits`）与源视图（`audio-edit-source`）的状态码、去重载荷与句轴读模型。
 *
 * 真实依赖：内存 SQLite + R: 下的 Data Root；任务中心与时长探测是替身（探测按文件名查假时长）。
 */
import { basename, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  db: null as unknown,
  visible: true,
  createOrReuseActive: vi.fn(),
  durations: new Map<string, number>(),
}));

await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/E07-audio-edits-route";
  mkdirSync(base, { recursive: true });
  process.env.MUVKA_DATA_DIR = mkdtempSync(join(base, "root-"));
});

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: fixture.db,
    taskCenter: { createOrReuseActive: fixture.createOrReuseActive },
  }),
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    fixture.visible && projectId === "prj_1" ? { id: projectId } : null,
}));
vi.mock("@/lib/server/deliveryMediaProbe", () => ({
  probeDeliveryMedia: async ({ mediaPath }: { mediaPath: string }) => {
    const ms = fixture.durations.get(basename(mediaPath));
    return ms === undefined
      ? { status: "unavailable" }
      : { status: "available", facts: { durationSec: ms / 1000 } };
  },
}));

const { createDb, projects, resolveDataPath, runMigrations, storyboards, users } = await import(
  "@muvka/db"
);
const { mkdirSync, writeFileSync } = await import("node:fs");
const { dirname } = await import("node:path");
const { recordMediaCandidate } = await import("@/lib/server/mediaCandidates");
const { encodeTtsLineFingerprint } = await import("@/lib/server/shotDialogueTimeline");
const { POST } = await import("./route");
const { GET } = await import("../audio-edit-source/route");

type Db = ReturnType<typeof createDb>;
const ctx = (projectId = "prj_1", storyboardId = "sb_1") => ({
  params: Promise.resolve({ projectId, storyboardId }),
});
const post = (body: unknown, projectId?: string, storyboardId?: string) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId, storyboardId),
  );
const getSource = (query: string, projectId?: string) =>
  GET(new Request(`http://x/${query}`), ctx(projectId));

function file(ref: string, ms: number) {
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, ref);
  fixture.durations.set(basename(ref), ms);
}

function seed() {
  const db: Db = createDb(":memory:");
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
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "P",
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
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      scriptEpisodeId: null,
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 5,
      visualPrompt: "p",
      videoDesc: {},
      relatedAssetIds: [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const record = (input: {
    name: string;
    ms: number;
    fingerprint?: string;
    state?: string;
    createdAt: number;
    select?: boolean;
  }) => {
    const ref = `storage/audio/${input.name}`;
    file(ref, input.ms);
    return recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: ref,
      state: input.state ?? "succeeded",
      createdAt: input.createdAt,
      ...(input.fingerprint ? { inputFingerprint: input.fingerprint } : {}),
      ...(input.select ? { select: true } : {}),
    });
  };
  const fact = (taskId: string, lineId: string, startMs: number, ms: number) =>
    encodeTtsLineFingerprint({
      taskId,
      lineId,
      speaker: "A",
      text: `text-${lineId}`,
      voiceProfileId: "vp_1",
      anchorSha256: "sha_1",
      anchorTranscript: "anchor",
      model: "tts::m",
      startMs,
      endMs: startMs + ms,
    });
  const l1 = record({
    name: "l1.wav",
    ms: 1000,
    fingerprint: fact("tts_1", "L1", 200, 1000),
    createdAt: 10,
  });
  const l2 = record({
    name: "l2.wav",
    ms: 800,
    fingerprint: fact("tts_1", "L2", 1600, 800),
    createdAt: 11,
  });
  const take = record({
    name: "l1b.wav",
    ms: 1200,
    fingerprint: fact("tts_0", "L1", 200, 1200),
    createdAt: 5,
  });
  const mix = record({
    name: "mix.wav",
    ms: 2600,
    fingerprint: "tts-premix:tts_1",
    createdAt: 12,
    select: true,
  });
  const whole = record({ name: "whole0.wav", ms: 1500, createdAt: 3 });
  const failed = record({ name: "failed.wav", ms: 900, state: "failed", createdAt: 4 });
  return { db, l1, l2, take, mix, whole, failed };
}

let kit: ReturnType<typeof seed>;

beforeEach(() => {
  fixture.visible = true;
  fixture.createOrReuseActive.mockReset();
  fixture.createOrReuseActive.mockImplementation(() => ({ reused: false, task: { id: "tsk_1" } }));
  fixture.durations.clear();
  kit = seed();
  fixture.db = kit.db;
});

const clip = (sourceCandidateId: string, startMs: number, endMs: number) => ({
  kind: "clip",
  sourceCandidateId,
  startMs,
  endMs,
});
const linesBody = (over: Record<string, unknown> = {}) => ({
  mode: "lines",
  sourceCandidateId: kit.mix.id,
  requestId: "request-0001",
  lines: [
    {
      lineId: "L1",
      segments: [clip(kit.l1.id, 0, 600)],
      speed: { kind: "factor", value: 1 } as Record<string, unknown>,
    },
  ],
  ...over,
});

describe("POST audio-edits", () => {
  it("rejects schema violations with 400 and never touches the task center", async () => {
    expect((await post({ mode: "lines" })).status).toBe(400);
    expect((await post({ ...linesBody(), extra: true })).status).toBe(400);
    expect((await post({ ...linesBody(), lines: [] })).status).toBe(400);
    expect((await post({ ...linesBody(), requestId: "short" })).status).toBe(400);
    expect(fixture.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("answers 404 for a foreign project, an unknown storyboard and an unknown source", async () => {
    fixture.visible = false;
    expect((await post(linesBody())).status).toBe(404);
    fixture.visible = true;
    expect((await post(linesBody(), "prj_1", "sb_missing")).status).toBe(404);
    expect((await post(linesBody({ sourceCandidateId: "mcd_nope" }))).status).toBe(404);
  });

  it("maps source facts to 409 / 413 / 422", async () => {
    const status = async (body: unknown) => {
      const response = await post(body);
      return [response.status, (await response.json()).error];
    };
    expect(await status(linesBody({ sourceCandidateId: kit.failed.id }))).toEqual([
      409,
      "audio_edit_source_not_ready",
    ]);
    expect(await status(linesBody({ sourceCandidateId: kit.whole.id }))).toEqual([
      409,
      "audio_edit_lines_unavailable",
    ]);
    expect(
      await status({
        mode: "whole",
        sourceCandidateId: kit.mix.id,
        requestId: "request-0002",
        edit: { segments: [clip(kit.mix.id, 0, 500)], speed: { kind: "factor", value: 1 } },
      }),
    ).toEqual([409, "audio_edit_use_lines_mode"]);
    const withSegments = (segments: unknown[], lineId = "L1") => {
      const body = linesBody();
      (body.lines[0] as { segments: unknown[]; lineId: string }).segments = segments;
      (body.lines[0] as { lineId: string }).lineId = lineId;
      return body;
    };
    expect(await status(withSegments([clip(kit.l2.id, 0, 500)]))).toEqual([
      422,
      "audio_edit_source_mismatch",
    ]);
    expect(await status(withSegments([clip(kit.l1.id, 0, 5000)]))).toEqual([
      422,
      "audio_edit_range_out_of_bounds",
    ]);
    expect(await status(withSegments([clip(kit.l1.id, 0, 500)], "NOPE"))).toEqual([
      422,
      "audio_edit_line_unknown",
    ]);
    expect(await status(withSegments([clip(kit.l1.id, 0, 1000)]))).toEqual([
      422,
      "audio_edit_noop",
    ]);
    expect(await status(withSegments([clip(kit.l1.id, 0, 50)]))).toEqual([
      422,
      "audio_edit_output_too_short",
    ]);
    const fit = linesBody();
    fit.lines[0]!.speed = { kind: "fit", targetMs: 100 };
    expect(await status(fit)).toEqual([422, "audio_edit_fit_out_of_range"]);
    fixture.durations.set("mix.wav", 16 * 60_000);
    expect(await status(linesBody())).toEqual([413, "audio_too_long"]);
    expect(fixture.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("creates the task with a requestId-free payload so the same edit dedupes", async () => {
    const first = await post(linesBody());
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ taskId: "tsk_1", reused: false });
    fixture.createOrReuseActive.mockImplementation(() => ({ reused: true, task: { id: "tsk_1" } }));
    const second = await post(linesBody({ requestId: "request-0099" }));
    expect(await second.json()).toEqual({ taskId: "tsk_1", reused: true });

    const [a, b] = fixture.createOrReuseActive.mock.calls.map((call) => call[0]);
    expect(a).toMatchObject({
      projectId: "prj_1",
      type: "audio_candidate_edit",
      relatedObject: { kind: "storyboard", id: "sb_1" },
      model: null,
      maxRetries: 1,
    });
    expect(JSON.stringify(a.payload)).not.toContain("request-");
    expect(a.payload).toEqual(b.payload);
    expect(a.payload.editHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("accepts a whole-mode edit of a source without a dialogue axis", async () => {
    const response = await post({
      mode: "whole",
      sourceCandidateId: kit.whole.id,
      requestId: "request-0003",
      edit: { segments: [clip(kit.whole.id, 0, 400)], speed: { kind: "factor", value: 1.5 } },
    });
    expect(response.status).toBe(202);
  });
});

describe("GET audio-edit-source", () => {
  it("requires candidateId and hides foreign projects and unknown candidates", async () => {
    expect((await getSource("")).status).toBe(400);
    fixture.visible = false;
    expect((await getSource(`?candidateId=${kit.mix.id}`)).status).toBe(404);
    fixture.visible = true;
    expect((await getSource("?candidateId=mcd_nope")).status).toBe(404);
    const failed = await getSource(`?candidateId=${kit.failed.id}`);
    expect([failed.status, (await failed.json()).error]).toEqual([
      409,
      "audio_edit_source_not_ready",
    ]);
    // 逐句候选是句轴载体，不能当源
    expect((await getSource(`?candidateId=${kit.l1.id}`)).status).toBe(409);
  });

  it("returns the lines view with the current candidate and the other takes", async () => {
    const response = await getSource(`?candidateId=${kit.mix.id}`);
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.mode).toBe("lines");
    expect(view.source).toMatchObject({ candidateId: kit.mix.id, durationMs: 2600 });
    expect(view.shotDurationMs).toBe(5000);
    expect(view.lines.map((l: { lineId: string }) => l.lineId)).toEqual(["L1", "L2"]);
    expect(view.lines[0]).toMatchObject({
      speaker: "A",
      text: "text-L1",
      startMs: 200,
      endMs: 1200,
      current: { candidateId: kit.l1.id, durationMs: 1000 },
    });
    expect(view.lines[0].takes).toEqual([
      { candidateId: kit.take.id, durationMs: 1200, createdAt: 5 },
    ]);
    expect(view.lines[1].takes).toEqual([]);
  });

  it("returns the whole view without lines for a source without an axis", async () => {
    const view = await (await getSource(`?candidateId=${kit.whole.id}`)).json();
    expect(view.mode).toBe("whole");
    expect(view.lines).toBeUndefined();
    expect(view.source.durationMs).toBe(1500);
  });
});
