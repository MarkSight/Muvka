import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  deliveryVariantGroups,
  deliveryVariantMembers,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import type { CreativeTags } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  recordManualDeliveryGateDecision,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import {
  addVariantMember,
  createVariantGroup,
  readVariantComparison,
  regenerateVariantMember,
} from "./dataObjects/variantGroupCommands";
import { readProjectDeliveryQuality } from "./deliveryQualityReadModel";
import {
  addPromoHookVariantMember,
  createPromoHookSwapState,
  createPromoHookVariantGroup,
  promotePromoHookVariant,
  regeneratePromoHookVariantMember,
} from "./promoClipPipeline";

const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_delivery_variants",
  actor: "system" as const,
  source: "task" as const,
  operationId: "delivery-variants-integration",
};

function dbFixture(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({
      id: "usr_variants",
      name: "Variants",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: context.projectId,
      userId: "usr_variants",
      name: "Delivery variants",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function member(candidateId: string, axisValue: string, extra: Record<string, unknown> = {}) {
  return {
    candidateKind: "promo_hook",
    candidateId,
    axisValue,
    aspectRatio: "16:9",
    locale: "en",
    ...extra,
  };
}

function passingGate(db: MarkArtLandDb, candidateId: string, fingerprint = "source-v1"): string {
  const created = createOrReuseDeliveryGateRun(db, context, {
    candidateKind: "promo_hook",
    candidateId,
    policyVersion: "delivery-v1",
    sourceFingerprint: fingerprint,
  });
  if (!created.ok) throw new Error(created.message);
  const evidence = recordDeliveryGateResult(db, context, created.value.id, {
    checkSource: "spec",
    checkId: "codec",
    status: "pass",
    ruleSource: "integration",
  });
  if (!evidence.ok) throw new Error(evidence.message);
  const completed = setDeliveryGateRunStatus(db, context, created.value.id, "pass");
  if (!completed.ok) throw new Error(completed.message);
  return created.value.id;
}

function hookScope(db: MarkArtLandDb) {
  return {
    db,
    context,
    batchId: "batch-1",
    clipId: "clip-1",
    sharedBodyId: "body-1",
    aspectRatio: "16:9" as const,
    locale: "en" as const,
    hookSwap: createPromoHookSwapState({
      bodyBytes: new Uint8Array([1, 2, 3]),
      hooks: [
        { id: "hook-a", bytes: new Uint8Array([4]), tags: { origin: "baseline" } },
        { id: "hook-b", bytes: new Uint8Array([5]), tags: { origin: "candidate" } },
        { id: "hook-c", bytes: new Uint8Array([6]), tags: { origin: "regenerated" } },
      ],
    }),
  };
}

function creativeTags(hookVariantId: string): CreativeTags {
  return {
    purpose: "official_trailer",
    hookType: "movement",
    hookVariantId,
    narrativeStyleId: "style-a",
    sceneStyleId: "scene-a",
    castRoles: ["hero"],
    durationTier: "short",
    aspect: "16:9" as const,
    gameplayProofKind: "clip" as const,
    gameplayProofProvenance: "imported" as const,
    ctaVariant: "cta-a",
    audioTone: "bold",
    engine: "local",
    seed: "seed-a",
  };
}

describe("交付变体集成：D-095、D-096、D-097、D-098", () => {
  it("只建立单实验轴并拒绝交付画幅、语言和 locale 轴，且同 key 的并发创建只保留一个 group", () => {
    const db = dbFixture();
    const input = {
      groupKey: "hook-style",
      targetKind: "promo_shared_body",
      targetId: "body-1",
      axis: "hook_style",
      baseline: member("baseline", "calm"),
    };
    const [first, repeated] = [
      createVariantGroup(db, context, input),
      createVariantGroup(db, context, input),
    ];
    expect(first.ok).toBe(true);
    expect(repeated).toMatchObject({ ok: false, code: "already_exists" });
    expect(db.select().from(deliveryVariantGroups).all()).toHaveLength(1);
    for (const axis of ["aspect", "aspect_ratio", "locale", "language"]) {
      const invalidAxis = createVariantGroup(db, context, { ...input, groupKey: axis, axis });
      expect(invalidAxis).toMatchObject({ ok: false, code: "invalid_input" });
    }
    if (!first.ok) throw new Error(first.message);
    expect(
      addVariantMember(db, context, first.value.group.id, member("same", "calm")),
    ).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("baseline、追加和重生成都保持项目与 lineage 范围，且只 supersede 指定成员", () => {
    const db = dbFixture();
    const created = createVariantGroup(db, context, {
      groupKey: "lineage",
      targetKind: "promo_shared_body",
      targetId: "body-1",
      axis: "hook_style",
      baseline: member("baseline", "calm"),
    });
    if (!created.ok) throw new Error(created.message);
    const left = addVariantMember(db, context, created.value.group.id, member("left", "urgent"));
    const right = addVariantMember(db, context, created.value.group.id, member("right", "playful"));
    if (!left.ok || !right.ok) throw new Error("variant add failed");
    expect(
      regenerateVariantMember(
        db,
        context,
        created.value.group.id,
        created.value.baseline.id,
        member("bad", "new"),
      ),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
    const successor = regenerateVariantMember(
      db,
      context,
      created.value.group.id,
      left.value.id,
      member("left-v2", "urgent-v2"),
    );
    if (!successor.ok) throw new Error(successor.message);
    const all = db.select().from(deliveryVariantMembers).all();
    expect(all.find((item) => item.id === created.value.baseline.id)).toMatchObject({
      status: "active",
      baselineMemberId: null,
    });
    expect(all.find((item) => item.id === left.value.id)).toMatchObject({ status: "superseded" });
    expect(all.find((item) => item.id === right.value.id)).toMatchObject({ status: "active" });
    expect(successor.value).toMatchObject({
      projectId: context.projectId,
      groupId: created.value.group.id,
      baselineMemberId: created.value.baseline.id,
      supersedesMemberId: left.value.id,
    });
  });

  it("hook adapter 复用 shared body、CreativeTags、batchId 和 clipId，并保留 hook helper 的成员边界", () => {
    const db = dbFixture();
    const scope = hookScope(db);
    const created = createPromoHookVariantGroup({
      ...scope,
      groupKey: "hook-lineage",
      axis: "hook_style",
      baseline: {
        hookId: "hook-a",
        axisValue: "calm",
        creativeTags: creativeTags("hook-a"),
        taskId: "task-a",
      },
    });
    if (!created.ok) throw new Error(created.message);
    const added = addPromoHookVariantMember({
      ...scope,
      groupId: created.value.group.id,
      member: {
        hookId: "hook-b",
        axisValue: "urgent",
        creativeTags: creativeTags("hook-b"),
        taskId: "task-b",
        outcome: { cost: 2 },
      },
    });
    if (!added.ok) throw new Error(added.message);
    expect(added.value).toMatchObject({
      batchId: "batch-1",
      clipId: "clip-1",
      taskId: "task-b",
      tags: creativeTags("hook-b"),
    });
    expect(
      addPromoHookVariantMember({
        ...scope,
        groupId: created.value.group.id,
        member: { hookId: "missing", axisValue: "invalid", creativeTags: creativeTags("missing") },
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    const regenerated = regeneratePromoHookVariantMember({
      ...scope,
      groupId: created.value.group.id,
      memberId: added.value.id,
      member: {
        hookId: "hook-c",
        axisValue: "urgent-v2",
        creativeTags: creativeTags("hook-c"),
        taskId: "task-c",
      },
    });
    expect(regenerated.ok && regenerated.value.supersedesMemberId).toBe(added.value.id);
  });

  it("对比保留 QC、结果与未完成排名；assertion 拒绝时不写 winner，只有 current pass 才可晋级并审计决定", () => {
    const db = dbFixture();
    const scope = hookScope(db);
    const created = createPromoHookVariantGroup({
      ...scope,
      groupKey: "promotion",
      axis: "hook_style",
      baseline: { hookId: "hook-a", axisValue: "calm", creativeTags: creativeTags("hook-a") },
    });
    if (!created.ok) throw new Error(created.message);
    const gateRunId = passingGate(db, "hook-b");
    const added = addPromoHookVariantMember({
      ...scope,
      groupId: created.value.group.id,
      member: {
        hookId: "hook-b",
        axisValue: "urgent",
        creativeTags: creativeTags("hook-b"),
        gateRunId,
        outcome: { score: 8 },
      },
    });
    if (!added.ok) throw new Error(added.message);
    const rejected = promotePromoHookVariant({
      ...scope,
      groupId: created.value.group.id,
      memberId: added.value.id,
      policyVersion: "delivery-v1",
      sourceFingerprint: "source-v2",
      workflowTargetObjectIds: ["unrelated_delivery_target"],
      decision: { reviewer: "reviewer", reason: "blocked must not write" },
    });
    expect(rejected).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(
      db
        .select()
        .from(deliveryVariantGroups)
        .where(eq(deliveryVariantGroups.id, created.value.group.id))
        .get()?.winnerMemberId,
    ).toBeNull();
    const resolved = resolveDeliveryGate(db, context, {
      candidateKind: "promo_hook",
      candidateId: "hook-b",
      policyVersion: "delivery-v1",
      sourceFingerprint: "source-v1",
    });
    expect(resolved).toMatchObject({
      ok: true,
      value: { applicability: "current", status: "pass" },
    });
    db.insert(tasks)
      .values({
        id: "review-note-1",
        projectId: context.projectId,
        type: "export",
        relatedObject: { kind: "review_note", id: "review-note" },
        description: "delivery review",
        state: "succeeded",
        payload: {
          workflowNodeId: "delivery_review",
          workflowReviewGateId: "game_promo_delivery_review",
        },
        createdAt: 1,
      })
      .run();
    const promoted = promotePromoHookVariant({
      ...scope,
      groupId: created.value.group.id,
      memberId: added.value.id,
      policyVersion: "delivery-v1",
      sourceFingerprint: "source-v1",
      decision: { reviewer: "reviewer", reason: "current pass" },
    });
    expect(promoted.ok, promoted.ok ? undefined : JSON.stringify(promoted.details)).toBe(true);
    if (!promoted.ok) throw new Error(promoted.message);
    expect(promoted.value).toMatchObject({
      winnerMemberId: added.value.id,
      winnerReviewer: "reviewer",
      winnerReason: "current pass",
    });
    const comparison = readVariantComparison(db, context, created.value.group.id);
    expect(
      comparison.ok && comparison.value.members.find((item) => item.id === added.value.id),
    ).toMatchObject({
      gateStatus: "pass",
      gateChecks: [{ checkId: "codec", status: "pass" }],
      isWinner: true,
      outcome: { score: 8 },
    });
  });

  it("项目交付 read model 输出 tracks API 和页面消费的 gate/manual、variant members 与 winner 形状", () => {
    const db = dbFixture();
    const manual = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "promo_hook",
      candidateId: "manual-hook",
      policyVersion: "delivery-v1",
      sourceFingerprint: "manual-source",
    });
    if (!manual.ok) throw new Error(manual.message);
    const decision = recordManualDeliveryGateDecision(
      db,
      { ...context, actor: "user" },
      manual.value.id,
      {
        decision: "approve",
        reviewerId: "usr_variants",
        reason: "人工确认",
      },
    );
    if (!decision.ok) throw new Error(decision.message);
    const group = createVariantGroup(db, context, {
      groupKey: "read-shape",
      targetKind: "promo_shared_body",
      targetId: "body-read",
      axis: "hook_style",
      baseline: member("manual-hook", "calm", {
        gateRunId: manual.value.id,
        tags: { hookVariantId: "manual-hook" },
      }),
    });
    if (!group.ok) throw new Error(group.message);
    const quality = readProjectDeliveryQuality(db, context);
    expect(quality).toMatchObject({ ok: true });
    if (!quality.ok) throw new Error(quality.message);
    expect(quality.value.gates[0]).toMatchObject({
      id: manual.value.id,
      status: "manual",
      applicability: "current",
      manualDecision: { reviewer: "usr_variants", reason: "人工确认" },
    });
    expect(quality.value.variants[0]).toMatchObject({
      id: group.value.group.id,
      winnerMemberId: null,
      members: [
        expect.objectContaining({
          candidateId: "manual-hook",
          gateStatus: "manual",
          isBaseline: true,
          isWinner: false,
        }),
      ],
    });
  });
});
