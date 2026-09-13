import { type MarkArtLandDb, createDb, runMigrations } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { projectChange } from "@markartland/shared";
import { TaskCenter } from "@markartland/tasks";
import { startBackgroundWarmup } from "./backgroundWarmup";
import { repairInvalidDefaultModelBindings } from "./defaultModels";
import { purgeExpiredLoginAttempts } from "./loginRateLimit";
import { measured } from "./perf";
import {
  handleProductionTaskChange,
  reconcileProductionRuns,
  startProductionReconcileLoop,
} from "./productionReconciler";
import { publishProjectChanges } from "./projectChangeEvents";
import { observePromoBatchTaskChange } from "./promoBatchOrchestrator";
import { buildPoolPolicy, startHealthLoop } from "./schedulerPolicy";
import { migrateProviderSecrets } from "./secrets";
import { applyTaskCancellationEffects } from "./taskCancellationEffects";
import { applyTaskFailureEffects } from "./taskFailureEffects";
import { taskProjectChanges } from "./taskProjectChanges";
import { repairStaleTextGenerationStates } from "./textGenerationStateRecovery";
import { startVideoRemoteRecoveryLoop } from "./videoRemoteRecovery";
import { registerWorkers } from "./workers";

/**
 * Server-side singleton: one db connection + one task center per process.
 * Survives Next.js dev-mode module reloads via globalThis.
 */

interface ServerContext {
  db: MarkArtLandDb;
  taskCenter: TaskCenter;
}

const globalRef = globalThis as unknown as { __markartland?: ServerContext };

export function serverContext(): ServerContext {
  if (globalRef.__markartland) return globalRef.__markartland;

  // Parallel tests mutate Data Root overrides for storage scenarios. Keeping
  // server state in memory prevents migrations from touching user data or a
  // temporary directory another test has already removed.
  const db = measured("startup:create-db", () =>
    createDb(process.env.VITEST ? ":memory:" : undefined),
  );
  // The db package self-locates its bundled migrations via import.meta.url
  // (it runs unbundled as a server-external package).
  try {
    measured("startup:migrations", () => runMigrations(db));
  } catch (error) {
    // Initialization did not publish the singleton. Close the failed handle so
    // repeated requests cannot accumulate WAL readers/locks while surfacing the
    // same migration error (the production incident on 2026-09-12 did exactly
    // that before the legacy journal was reconciled).
    db.$client.close();
    throw error;
  }
  // Independent startup repairs — batched into one measured block to reduce
  // per-call overhead (all are synchronous on the same SQLite connection).
  measured("startup:repairs", () => {
    migrateProviderSecrets(db, BUILTIN_PROVIDERS);
    repairInvalidDefaultModelBindings(db);
    repairStaleTextGenerationStates(db);
    purgeExpiredLoginAttempts(Date.now(), db);
  });

  // Each model connection is a managed pool; the scheduler reads per-provider
  // concurrency/rate/health live via this policy. maxConcurrency is the overall
  // safety cap across all pools.
  const taskCenter = new TaskCenter(db, {
    pollMs: 3000, // fallback cadence; actual dispatch is driven by requestTick microtasks
    maxConcurrency: 16,
    policy: buildPoolPolicy(db),
    onTaskChange: (event) => {
      // Task observers are side channels. A broken observer must not abort the
      // TaskCenter's durable state transition or prevent the other observers
      // (including production reconciliation) from running.
      safeObserver("production-task", () => {
        handleProductionTaskChange(db, event);
        if (event.type === "updated" && event.task.state !== "pending") {
          reconcileProductionRuns(db, taskCenter);
        }
      });
      safeObserver("promo-batch", () => observePromoBatchTaskChange(db, taskCenter, event));
      safeObserver("task-cancellation", () => applyTaskCancellationEffects(db, event.task));
      safeObserver("task-failure", () => applyTaskFailureEffects(db, event.task));
      safeObserver("project-changes", () =>
        publishProjectChanges({
          projectId: event.task.projectId,
          changes: taskProjectChanges(event.task.projectId),
        }),
      );
    },
  });
  // Without registered workers the center polls forever and every task stays
  // "pending" — registration must happen before the loop starts.
  registerWorkers(db, taskCenter);
  measured("startup:task-center", () => taskCenter.start());
  // Startup and task-finalization both use reconcileProductionRuns. A crash
  // after the DB transaction but before task delivery is therefore repaired
  // before the low-frequency compensation loop takes over.
  measured("startup:production-reconcile", () => {
    reconcileProductionRuns(db, taskCenter);
    if (!process.env.VITEST) startProductionReconcileLoop(db, taskCenter);
  });
  measured("startup:health-loop", () => startHealthLoop(db));
  if (!process.env.VITEST) {
    measured("startup:video-remote-recovery", () =>
      startVideoRemoteRecoveryLoop(db, {
        onCandidateChange: (event) =>
          publishProjectChanges({
            projectId: event.projectId,
            changes: [
              projectChange("video_tracks", {
                projectId: event.projectId,
                objectId: event.trackId,
              }),
            ],
          }),
      }),
    );
  }
  if (!process.env.VITEST) startBackgroundWarmup(db);

  globalRef.__markartland = { db, taskCenter };
  return globalRef.__markartland;
}

function safeObserver(name: string, observer: () => void): void {
  try {
    observer();
  } catch (error) {
    console.error(`[server-context] ${name} observer failed:`, error);
  }
}
