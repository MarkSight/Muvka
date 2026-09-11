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

// Real SQLite orchestration acceptance. Provider/render adapters are verified
// separately; these assertions do not claim browser or real-model coverage.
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
      for (let cycle = 0; cycle < 20; cycle++) {
        const reconciled = reconcileRun(db, ctx, runId);
        if (!reconciled.ok) throw new Error(reconciled.message);
        if (!reconciled.value.enqueued.length) break;
        for (const pending of reconciled.value.enqueued) {
          const type = pending.operationKey.split("::")[2]!;
          seen.push(type);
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
