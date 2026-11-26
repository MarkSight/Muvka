/**
 * 自动生产模式下的交付门禁与角色设定板确认集成契约。
 *
 * 设计来源：`packages/shared/src/automationPolicy.ts`（自动生产策略）与
 * `apps/web/src/lib/server/deliveryGateAssertion.ts`（交付断言）。守护的契约：
 *   1. review 模式（测试进程默认）行为与改动前逐字节一致：人工批准的 gate 与缺失的评审记录都阻断；
 *   2. auto 模式命中 `deliveryReview` 门时：把既有的人工批准当有效证据（包括平时不允许手动放行的
 *      `export` 入口），并把「可达但没有评审记录」改记为允许的 `workflow_review_automated`；
 *   3. 自动放行只补「人还没点」这一层证据：`fail` 与 `review_unreachable` 等确定性阻断仍 fail closed；
 *   4. 角色设定板自动确认只在 auto 模式生效、幂等、fail-soft，并按「候选采用」门判定。
 * fixture 说明：内存库 + 真实迁移 + 一个 game_promo 项目；`game_promo` 场景自带一个
 * `game_promo_delivery_review` 评审门，因此项目级断言能真实走到 `workflow_review_*` 分支。
 */

import { join } from "node:path";
import { type MuvkaDb, assets, createDb, projects, runMigrations, users } from "@muvka/db";
import { describe, expect, it } from "vitest";
import { writeAutomationPolicy } from "./automationPolicy";
import { autoConfirmCharacterSheetIfEligible } from "./automationSheetConfirmation";
import {
  type DeliveryGateResolution,
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  recordManualDeliveryGateDecision,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import {
  DeliveryGateAssertionError,
  assertProjectDeliveryGate,
  evaluateDeliveryGateAssertion,
  evaluateProjectDeliveryGateAssertion,
} from "./deliveryGateAssertion";
import type { WorkflowReviewGateEvaluation } from "./workflowReviewGate";

const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_automation_delivery",
  actor: "system" as const,
  source: "task" as const,
  operationId: "automation-delivery-gate-test",
};
const gateIdentity = {
  candidateKind: "media_candidate",
  candidateId: "candidate_delivery",
  policyVersion: "delivery-v1",
  sourceFingerprint: "source-v1",
};

/** 内存库 + 真实迁移 + 一个 game_promo 项目；`context.projectId` 就是它的 id。 */
function dbFixture(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({
      id: "usr_automation",
      name: "Automation user",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: context.projectId,
      userId: "usr_automation",
      name: "Automation delivery project",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

/**
 * 把 gate run 推到指定终态后再解析：`pass` / `fail` 先记一条 spec 检查再置状态，`manual` 记一条
 * 用户 approve 决策。命令返回失败直接抛，避免后续断言在空值上得出假结论。
 */
function currentResolution(
  db: MuvkaDb,
  status: "pass" | "fail" | "manual" = "pass",
): DeliveryGateResolution {
  const created = createOrReuseDeliveryGateRun(db, context, gateIdentity);
  if (!created.ok) throw new Error(created.message);
  if (status === "pass" || status === "fail") {
    const check = recordDeliveryGateResult(db, context, created.value.id, {
      checkSource: "spec",
      checkId: `spec-${status}`,
      status,
      ruleSource: "integration",
    });
    if (!check.ok) throw new Error(check.message);
    const completed = setDeliveryGateRunStatus(db, context, created.value.id, status);
    if (!completed.ok) throw new Error(completed.message);
  }
  if (status === "manual") {
    const decision = recordManualDeliveryGateDecision(
      db,
      { ...context, actor: "user" },
      created.value.id,
      { decision: "approve", reviewerId: "usr_automation", reason: "人工确认" },
    );
    if (!decision.ok) throw new Error(decision.message);
  }
  const resolved = resolveDeliveryGate(db, context, gateIdentity);
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved.value;
}

/** 合成一条「评审 gate 可达但没有成功评审记录」的评估结果，供纯函数分支测试。 */
function missingReviewGate(): WorkflowReviewGateEvaluation {
  return {
    blocked: true,
    targetObjectIds: ["delivery_asset"],
    gates: [
      {
        id: "delivery_review",
        label: "Delivery review",
        objectIds: ["video_track"],
        requiredBefore: ["delivery_asset"],
        appliesToTargets: ["delivery_asset"],
        evidenceTaskIds: [],
        satisfied: false,
        reason: "review_missing",
      },
    ],
  };
}

/** 合成一条「评审 gate 不可达」的评估结果：工作流层视为 satisfied，交付断言仍要阻断。 */
function unreachableReviewGate(): WorkflowReviewGateEvaluation {
  return {
    blocked: false,
    targetObjectIds: ["delivery_asset"],
    gates: [
      {
        id: "delivery_review",
        label: "Delivery review",
        objectIds: ["video_track"],
        requiredBefore: ["delivery_asset"],
        appliesToTargets: ["delivery_asset"],
        evidenceTaskIds: [],
        satisfied: true,
        reason: "review_unreachable",
      },
    ],
  };
}

/** 往 fixture 项目里插一条资产；只覆盖测试关心的列，其余走表默认值。 */
function insertAsset(
  db: MuvkaDb,
  values: Pick<typeof assets.$inferInsert, "id" | "type"> &
    Partial<Pick<typeof assets.$inferInsert, "generatedImagePath" | "referenceImagePath">>,
): void {
  db.insert(assets)
    .values({
      projectId: context.projectId,
      name: values.id,
      createdAt: 1,
      updatedAt: 1,
      ...values,
    })
    .run();
}

describe("自动生产下的交付门禁断言", () => {
  it("review 模式（测试默认）保持旧语义：人工批准与缺失评审记录都阻断", () => {
    const db = dbFixture();
    currentResolution(db, "manual");
    const evaluation = evaluateProjectDeliveryGateAssertion(db, context, {
      ...gateIdentity,
      target: "export",
    });
    expect(evaluation).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_manual_not_allowed", "workflow_review_missing"],
    });
  });

  it("auto 模式把人工批准当有效证据，并放行缺失评审记录", () => {
    const db = dbFixture();
    writeAutomationPolicy({ mode: "auto" }, db);
    currentResolution(db, "manual");
    // `export` 入口平时不允许手动放行（没有传 allowManualApproval）；auto 模式下策略覆盖这一限制。
    const evaluation = evaluateProjectDeliveryGateAssertion(db, context, {
      ...gateIdentity,
      target: "export",
    });
    expect(evaluation).toMatchObject({
      allowed: true,
      reasons: ["delivery_gate_manual_approved", "workflow_review_automated"],
    });
    // 同一个策略下 assert 版本同样放行，证明导出/交付资产/交付变体三处入口都消费自动证据。
    expect(() =>
      assertProjectDeliveryGate(db, context, { ...gateIdentity, target: "delivery_asset" }),
    ).not.toThrow();
  });

  it("auto 模式仍 fail closed：确定失败的 gate 不放行", () => {
    const db = dbFixture();
    writeAutomationPolicy({ mode: "auto" }, db);
    currentResolution(db, "fail");
    const evaluation = evaluateProjectDeliveryGateAssertion(db, context, {
      ...gateIdentity,
      target: "delivery_variant",
    });
    expect(evaluation).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_failed", "workflow_review_automated"],
    });
    expect(() =>
      assertProjectDeliveryGate(db, context, { ...gateIdentity, target: "delivery_variant" }),
    ).toThrow(DeliveryGateAssertionError);
  });

  it("纯函数默认不放行；allowAutomatedReview 只改写 review_missing，review_unreachable 仍阻断", () => {
    const db = dbFixture();
    const passing = currentResolution(db, "pass");

    const missing = evaluateDeliveryGateAssertion(
      { target: "delivery_asset" },
      passing,
      missingReviewGate(),
    );
    expect(missing).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_passed", "workflow_review_missing"],
    });

    const automated = evaluateDeliveryGateAssertion(
      { target: "delivery_asset", allowAutomatedReview: true },
      passing,
      missingReviewGate(),
    );
    expect(automated).toMatchObject({
      allowed: true,
      reasons: ["delivery_gate_passed", "workflow_review_automated"],
    });

    // 不可达 gate 是场景配置问题，自动化只补「人还没点」的证据，不覆盖这一类阻断。
    const unreachable = evaluateDeliveryGateAssertion(
      { target: "delivery_asset", allowManualApproval: true, allowAutomatedReview: true },
      passing,
      unreachableReviewGate(),
    );
    expect(unreachable).toMatchObject({
      allowed: false,
      reasons: ["delivery_gate_passed", "workflow_review_unreachable"],
    });
  });
});

describe("自动生产的角色设定板确认", () => {
  it("review 模式不写确认（与旧行为一致）", () => {
    const db = dbFixture();
    insertAsset(db, {
      id: "ast_review",
      type: "character",
      generatedImagePath: "storage/images/ast_review.png",
    });
    expect(
      autoConfirmCharacterSheetIfEligible(db, {
        projectId: context.projectId,
        assetId: "ast_review",
      }),
    ).toEqual({ confirmed: false, reason: "automation_inactive" });
    const row = db.select().from(assets).get();
    expect(row?.sheetConfirmedImagePath).toBeNull();
  });

  it("auto 模式确认角色的当前设定图，且第二次调用幂等不重写", () => {
    const db = dbFixture();
    writeAutomationPolicy({ mode: "auto" }, db);
    const imagePath = "storage/images/ast_hero.png";
    insertAsset(db, {
      id: "ast_hero",
      type: "character",
      generatedImagePath: imagePath,
    });
    expect(
      autoConfirmCharacterSheetIfEligible(db, {
        projectId: context.projectId,
        assetId: "ast_hero",
      }),
    ).toEqual({ confirmed: true, reason: "auto_confirmed" });
    const first = db.select().from(assets).get();
    expect(first?.sheetConfirmedImagePath).toBe(imagePath);

    // 第二次：幂等命中，不改变 updatedAt，也不重复上报变更。
    expect(
      autoConfirmCharacterSheetIfEligible(db, {
        projectId: context.projectId,
        assetId: "ast_hero",
      }),
    ).toEqual({ confirmed: true, reason: "already_confirmed" });
    expect(db.select().from(assets).get()?.updatedAt).toBe(first?.updatedAt);
  });

  it("非角色 / 没有当前设定图 / 资产不存在分别返回具名原因", () => {
    const db = dbFixture();
    writeAutomationPolicy({ mode: "auto" }, db);
    insertAsset(db, {
      id: "ast_scene",
      type: "scene",
      generatedImagePath: "storage/images/ast_scene.png",
    });
    insertAsset(db, { id: "ast_empty", type: "character" });
    const confirm = (assetId: string) =>
      autoConfirmCharacterSheetIfEligible(db, { projectId: context.projectId, assetId });

    expect(confirm("ast_scene")).toEqual({ confirmed: false, reason: "not_character" });
    expect(confirm("ast_empty")).toEqual({ confirmed: false, reason: "sheet_missing" });
    expect(confirm("ast_missing")).toEqual({ confirmed: false, reason: "asset_not_found" });
  });

  it("候选采用门被保留为人工时，auto 总模式也不自动确认", () => {
    const db = dbFixture();
    writeAutomationPolicy({ mode: "auto", gates: { candidateAdoption: "manual" } }, db);
    insertAsset(db, {
      id: "ast_manual_gate",
      type: "character",
      generatedImagePath: "storage/images/ast_manual_gate.png",
    });
    expect(
      autoConfirmCharacterSheetIfEligible(db, {
        projectId: context.projectId,
        assetId: "ast_manual_gate",
      }),
    ).toEqual({ confirmed: false, reason: "automation_inactive" });
  });
});
