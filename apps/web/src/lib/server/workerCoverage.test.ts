/**
 * 任务类型与 worker 注册覆盖率的源码 tripwire 测试（D-013）。
 *
 * 为何用源码断言而不是运行时断言：`TaskCenter.tick()` 只处理类型已注册 worker 的 pending 行
 * （`this.workers.has(t.type)`）。可创建却没有 worker 的任务类型永不派发、不失败也不超时，一直挂成
 * pending 且哪里都不报错——第一阶段那九个场景任务类型正是这样发出去的（`public` + `agentCreatable`，
 * 背后没有 worker）。构造真实 worker 集合会拉起整个 server context，所以这里直接读 `workers.ts` 文本。
 *
 * 守护的契约：`TaskType` 的每个取值都有 worker；每个 `creatableEntrypoints` 非空的类型都有 worker；
 * 九个没有 worker 的场景阶段在所有入口都关闭（`availability` 为 disabled、无创建入口、非 agentCreatable）。
 * 来源：D-013、D-014。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SCENARIO_TASK_TYPES_WITHOUT_WORKER,
  TaskType,
  allTaskCapabilities,
  taskCapability,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";

/** 被扫描的 worker 注册源码（含注释）；新增任务类型时这里会失败，改前先读本文件。 */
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
  // registerWorkers 里有一个循环覆盖这个列表里的每个类型。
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
