/**
 * 三种场景（漫画短剧 / 游戏推广 / 广告系列）在真实 SQLite 上的制作编排验收。
 *
 * 跨层：`saveCreativePlan` 与 `productionRunCommands` → `reconcileRun` 调度 →
 * `productionRunReadModel` 读取视图。
 * 真实依赖：真实迁移建表、`packages/shared` 的三种 creativePlan fixture。
 * 替身：provider 与渲染适配器不参与，operation 的 outputs 由用例直接注入；
 * 这两个适配器另有测试。这样取舍是为了把断言收在编排上——依赖顺序（先 `assess_quality`
 * 再 `compose_timeline`、先 `compose_timeline` 再 `deliver_artifact`）与重复完成的幂等性。
 * 因此本文件不代表浏览器行为或真实模型产出的可用性。
 */
import { join } from "node:path";
import {
  createDb,
  productionEvents,
  productionOperations,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { validateCreativePlan } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  adSeriesPlan,
  comicDramaPlan,
  gamePromoPlan,
} from "../../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures";
import { createOperationContext } from "../dataObjects/contracts";
import { saveCreativePlan } from "../dataObjects/creativePlanCommands";
import {
  completeProductionOperation,
  getProductionOperationOutputs,
  startProductionRun,
} from "../dataObjects/productionRunCommands";
import { reconcileRun } from "../productionReconciler";
import { readRunView } from "../productionRunReadModel";

// 真实 SQLite 上的编排验收：provider 与渲染适配器另有测试，这里不断言浏览器行为与真实模型产出。
describe("three-scenario durable production coordination", () => {
  for (const factory of [comicDramaPlan, gamePromoPlan, adSeriesPlan]) {
    it(`${factory.name}: waits for quality, composition and every selected delivery`, () => {
      const db = createDb(":memory:");
      runMigrations(db, join(__dirname, "../../../../../../packages/db/drizzle"));
      db.insert(users)
        .values({ id: "u", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
        .run();
      db.insert(projects)
        .values({ id: "p", userId: "u", name: "Production", createdAt: 1, updatedAt: 1 })
        .run();
      const parsed = validateCreativePlan(factory({ projectId: "p" }));
      if (!parsed.ok) throw new Error(parsed.message);
      const plan = parsed.value;
      const ctx = createOperationContext({
        projectId: "p",
        actor: "worker",
        source: "task",
        operationId: "acceptance",
      });
      expect(saveCreativePlan(db, ctx, { plan, requestId: "save" }).ok).toBe(true);
      // 挑一个带镜头的交付物：只有它会走完 prepare → generate → assess → compose → deliver 全链路。
      const deliverable = plan.deliverables.find((item) => item.requiredShotIds.length > 0)!;
      const started = startProductionRun(db, ctx, {
        projectId: "p",
        planRef: { planId: plan.planId, revision: plan.revision },
        deliverableIds: [deliverable.id],
        executionMode: "auto",
        requestId: "start",
        actor: "u",
      });
      if (!started.ok) throw new Error(started.message);
      const runId = started.value.run.id;
      const seen: string[] = [];
      // 反复 reconcile 直到没有新待办；每轮把调度出来的 operation 就地完成，
      // outputs 用受控值代替 provider 结果。上限 20 轮只为防死循环。
      for (let cycle = 0; cycle < 20; cycle++) {
        const reconciled = reconcileRun(db, ctx, runId);
        if (!reconciled.ok) throw new Error(reconciled.message);
        if (!reconciled.value.enqueued.length) break;
        for (const pending of reconciled.value.enqueued) {
          const type = pending.operationKey.split("::")[2]!;
          seen.push(type);
          // 依赖顺序守卫：调度的先后必须满足质量评估先于合成、合成先于交付。
          if (type === "compose_timeline") expect(seen).toContain("assess_quality");
          if (type === "deliver_artifact") expect(seen).toContain("compose_timeline");
          const outputs =
            type === "deliver_artifact"
              ? {
                  artifact: {
                    artifactId: "artifact",
                    kind: "main",
                    planRevision: plan.revision,
                    contentHash: "controlled-provider-artifact",
                    location: { kind: "local_path", value: "controlled-provider.mp4" },
                    durationMs: 4000,
                  },
                }
              : { marker: type };
          expect(
            completeProductionOperation(db, ctx, {
              operationKey: pending.operationKey,
              attempt: pending.attempt,
              outputs,
            }).ok,
          ).toBe(true);
          const eventCount = db.select().from(productionEvents).all().length;
          // 同一 operation 再完成一次：仍返回成功，且不追加事件（幂等）。
          expect(
            completeProductionOperation(db, ctx, {
              operationKey: pending.operationKey,
              attempt: pending.attempt,
              outputs,
            }).ok,
          ).toBe(true);
          expect(db.select().from(productionEvents).all()).toHaveLength(eventCount);
          expect(getProductionOperationOutputs(db, runId, pending.operationKey)).toEqual(outputs);
        }
      }
      // 五种 operation 都出现过（Set 去重后比较，刚好等于全集）。
      expect(new Set(seen)).toEqual(
        new Set([
          "prepare_materials",
          "generate_media",
          "assess_quality",
          "compose_timeline",
          "deliver_artifact",
        ]),
      );
      const view = readRunView(db, runId);
      expect(view.ok && view.value.view.status).toBe("completed");
      expect(view.ok && view.value.view.completedDeliverables).toEqual([deliverable.id]);
      expect(view.ok && view.value.view.missingDeliverables).toEqual([]);
      expect(
        db
          .select()
          .from(productionOperations)
          .all()
          .every((op) => op.state === "succeeded"),
      ).toBe(true);
      db.$client.close();
    });
  }
});
