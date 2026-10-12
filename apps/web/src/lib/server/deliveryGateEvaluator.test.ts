import { join } from "node:path";
import { createDb, projects, runMigrations, users } from "@markartland/db";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type EvaluateAndRecordDeliveryGateInput,
  evaluateAndRecordDeliveryGate,
} from "./deliveryGateEvaluator";
import { clearDeliveryMediaProbeCache } from "./deliveryMediaProbe";
import { TRACK_MASTER_POLICY_VERSION, trackMasterSpecForAspect } from "./deliveryProfiles";
import type { DeliverySpecProfile } from "./deliverySpecPolicy";
import type { FfmpegCommandRunner } from "./ffmpeg";

const context = {
  projectId: "p",
  actor: "system" as const,
  source: "task" as const,
  operationId: "evaluator-test",
};
const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function dbFixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({ id: "u", name: "U", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "p",
      userId: "u",
      name: "P",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

/** 1080×1920、24 fps、h264，无音轨：轨成片规格的合格探测输出。 */
function masterProbe(withAudio = false) {
  return JSON.stringify({
    format: { format_name: "mov,mp4", duration: "5", bit_rate: "9000000" },
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "h264",
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        avg_frame_rate: "24/1",
        sample_aspect_ratio: "1:1",
      },
      ...(withAudio
        ? [{ index: 1, codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000" }]
        : []),
    ],
  });
}

function summary(i: number, peak: number) {
  return `Summary:\n  Integrated loudness:\n    I:         ${i} LUFS\n  Loudness range:\n    LRA:   3.0 LU\n  True peak:\n    Peak:      ${peak} dBFS\n`;
}

function runner(probe: string, ffmpegStderr = summary(-14, -2)): FfmpegCommandRunner {
  return async (command) =>
    command === "ffprobe" ? { stdout: probe, stderr: "" } : { stdout: "", stderr: ffmpegStderr };
}

const masterSpec = trackMasterSpecForAspect("9:16");

function baseInput(
  patch: Partial<EvaluateAndRecordDeliveryGateInput> & { id: string },
): EvaluateAndRecordDeliveryGateInput {
  const { id, ...rest } = patch;
  return {
    candidateKind: "media_candidate",
    candidateId: id,
    sourceFingerprint: id,
    mediaPath: `${id}.mp4`,
    profile: masterSpec,
    probe: { runCommand: runner(masterProbe()) },
    ...rest,
  };
}

const sourcePass = {
  status: "pass" as const,
  ruleSource: "resolveMediaCandidateGateEvidence",
  expected: { sourceGate: "pass" },
  actual: { basis: "gate_run", sourceRunId: "run-1" },
};

beforeEach(() => clearDeliveryMediaProbeCache());

describe("visualPolicy = inherited_from_source（D-502）", () => {
  it("B-502-pass：规格全过且源采用证据成立 → run pass，没有六个视觉占位项", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({ id: "m1", visualPolicy: "inherited_from_source", sourceSelection: sourcePass }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("pass");
    expect(result.value.results.filter((r) => r.checkSource === "visual")).toEqual([]);
    expect(
      result.value.results.find(
        (r) => r.checkSource === "quality_evidence" && r.checkId === "source.selection",
      ),
    ).toMatchObject({ status: "pass" });
    expect(result.value.policyVersion).toBe(TRACK_MASTER_POLICY_VERSION);
  });

  it("B-502-manual：人工批准的 actual（basis=manual_gate_decision）原样落库，状态由调用方给定的 pass 决定", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({
        id: "m2",
        visualPolicy: "inherited_from_source",
        sourceSelection: {
          ...sourcePass,
          actual: {
            basis: "manual_gate_decision",
            sourceRunId: "run-2",
            reviewerId: "u",
            reason: "looks fine",
          },
        },
      }),
    );
    expect(result.ok && result.value.status).toBe("pass");
    if (!result.ok) return;
    const row = result.value.results.find((r) => r.checkId === "source.selection");
    expect(JSON.stringify(row?.actual ?? row)).toContain("manual_gate_decision");
  });

  it("B-502-legacy：源证据 unchecked → run unchecked，不会 pass", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({
        id: "m3",
        visualPolicy: "inherited_from_source",
        sourceSelection: { ...sourcePass, status: "unchecked", detail: "legacy_unverifiable" },
      }),
    );
    expect(result.ok && result.value.status).toBe("unchecked");
  });

  it("源证据 fail → run fail", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({
        id: "m4",
        visualPolicy: "inherited_from_source",
        sourceSelection: { ...sourcePass, status: "fail" },
      }),
    );
    expect(result.ok && result.value.status).toBe("fail");
  });

  it("B-502-audio-present：规格里音轨不该存在却探到音轨 → run fail，即便源证据 pass", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({
        id: "m5",
        visualPolicy: "inherited_from_source",
        sourceSelection: sourcePass,
        probe: { runCommand: runner(masterProbe(true)) },
      }),
    );
    expect(result.ok && result.value.status).toBe("fail");
    if (!result.ok) return;
    expect(result.value.results.find((r) => r.checkId === "audio.absent")?.status).toBe("fail");
  });

  it("缺 sourceSelection 或同时带 visualEvidence 都是 invalid_input：继承模式只认一种证据来源", async () => {
    const db = dbFixture();
    const missing = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({ id: "m6", visualPolicy: "inherited_from_source" }),
    );
    expect(missing).toMatchObject({ ok: false, code: "invalid_input" });
    const both = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({
        id: "m7",
        visualPolicy: "inherited_from_source",
        sourceSelection: sourcePass,
        visualEvidence: { availability: "not_completed" },
      }),
    );
    expect(both).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("visualPolicy 缺省 = required（B-502-required-unchanged）", () => {
  it("缺省行为不变：六项视觉占位 unchecked，run unchecked", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(db, context, baseInput({ id: "r1" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("unchecked");
    expect(
      result.value.results.filter((r) => r.checkSource === "visual" && r.status === "unchecked"),
    ).toHaveLength(6);
  });

  it("required 下传 sourceSelection 被拒绝，防止拿源证据绕过视觉证据", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(
      db,
      context,
      baseInput({ id: "r2", visualPolicy: "required", sourceSelection: sourcePass }),
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("规格含响度规则时自动实测（D-512 / B-512-loudness）", () => {
  const loudnessSpec: DeliverySpecProfile = {
    id: "loud",
    version: "2",
    audio: {
      required: true,
      integratedLufs: { min: -15, max: -13 },
      truePeak: { max: -1 },
    },
  };
  const withAudioProbe = masterProbe(true);

  async function run(id: string, stderr: string) {
    const db = dbFixture();
    return evaluateAndRecordDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: id,
      sourceFingerprint: id,
      mediaPath: `${id}.mp4`,
      profile: loudnessSpec,
      visualPolicy: "inherited_from_source",
      sourceSelection: sourcePass,
      probe: { runCommand: runner(withAudioProbe, stderr) },
    });
  }

  it("实测 −14 LUFS / −2 dBTP → 响度两项 pass，run pass", async () => {
    const result = await run("l1", summary(-14, -2));
    expect(result.ok && result.value.status).toBe("pass");
    if (!result.ok) return;
    expect(result.value.results.find((r) => r.checkId === "audio.integrated_lufs")?.status).toBe(
      "pass",
    );
  });

  it("I 超范围 → audio.integrated_lufs fail，run fail", async () => {
    const result = await run("l2", summary(-18.5, -2));
    expect(result.ok && result.value.status).toBe("fail");
    if (!result.ok) return;
    expect(result.value.results.find((r) => r.checkId === "audio.integrated_lufs")?.status).toBe(
      "fail",
    );
  });

  it("真峰值超限 → audio.true_peak fail", async () => {
    const result = await run("l3", summary(-14, -0.2));
    expect(result.ok && result.value.status).toBe("fail");
  });

  it("日志解析失败 → 响度项 unchecked，run unchecked，不当 pass", async () => {
    const result = await run("l4", "garbage");
    expect(result.ok && result.value.status).toBe("unchecked");
    if (!result.ok) return;
    expect(result.value.results.find((r) => r.checkId === "audio.integrated_lufs")?.status).toBe(
      "unchecked",
    );
  });

  it("调用方显式 probe.measureLoudness=false 时不测量（响度项 unchecked）", async () => {
    const db = dbFixture();
    const result = await evaluateAndRecordDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "l5",
      sourceFingerprint: "l5",
      mediaPath: "l5.mp4",
      profile: loudnessSpec,
      visualPolicy: "inherited_from_source",
      sourceSelection: sourcePass,
      probe: { runCommand: runner(withAudioProbe), measureLoudness: false },
    });
    expect(result.ok && result.value.status).toBe("unchecked");
  });
});
