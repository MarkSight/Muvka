import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SCENARIO_TASK_TYPES_WITHOUT_WORKER,
  TaskType,
  allTaskCapabilities,
  taskCapability,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";

/**
 * Tripwire for the silent-hang failure mode.
 *
 * `TaskCenter.tick()` only considers pending rows whose type has a registered
 * worker (`this.workers.has(t.type)`). A task type that is creatable but has no
 * worker therefore never dispatches, never fails and never times out — it sits
 * "pending" forever with no error anywhere. That is exactly what happened to
 * the nine Phase-1.2 scenario task types, which shipped as `public` +
 * `agentCreatable` with no worker behind them.
 *
 * These tests read `registerWorkers` as text rather than executing it, because
 * constructing the real worker set would pull in the whole server context.
 */
const WORKERS_SOURCE = readFileSync(
  fileURLToPath(new URL("./workers.ts", import.meta.url)),
  "utf8",
);

function registeredWorkerTypes(): Set<string> {
  const explicit = [
    ...WORKERS_SOURCE.matchAll(/registerAuditedWorker\(\s*taskCenter,\s*"([a-z_]+)"/g),
  ]
    .map((match) => match[1])
    .filter((value): value is string => !!value);
  const types = new Set(explicit);
  // One loop in registerWorkers covers every type in this list.
  if (WORKERS_SOURCE.includes("of SCENARIO_TASK_TYPES_WITHOUT_WORKER")) {
    for (const type of SCENARIO_TASK_TYPES_WITHOUT_WORKER) types.add(type);
  }
  return types;
}

describe("task worker coverage", () => {
  it("registers a worker for every task type, so no row can hang in pending", () => {
    const registered = registeredWorkerTypes();
    const missing = TaskType.options.filter((type) => !registered.has(type));

    expect(missing).toEqual([]);
  });

  it("keeps every creatable task type backed by a worker", () => {
    const registered = registeredWorkerTypes();
    const creatableWithoutWorker = allTaskCapabilities()
      .filter((capability) => capability.creatableEntrypoints.length > 0)
      .map((capability) => capability.type)
      .filter((type) => !registered.has(type));

    expect(creatableWithoutWorker).toEqual([]);
  });

  it("keeps the nine scenario stages without a worker closed at every entrypoint", () => {
    for (const type of [
      "lesson_plan_generation",
      "slide_generation",
      "avatar_generation",
      "concept_generation",
      "variant_generation",
      "level_generation",
      "gameplay_capture",
      "branch_design_generation",
      "branch_assembly",
    ] as const) {
      const capability = taskCapability(type);
      expect(capability.availability).toBe("disabled");
      expect(capability.creatableEntrypoints).toEqual([]);
      expect(capability.agentCreatable).toBe(false);
      expect(capability.disabledReason).toBeTruthy();
    }
  });
});
