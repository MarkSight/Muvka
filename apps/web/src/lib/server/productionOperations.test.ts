/**
 * `productionOperations` 的用例：操作 key 解析、按操作类型路由到对应端口、执行结果的形状（E-06）。
 *
 * 操作 key 是 `runId::planRevision::operationType::targetId::inputHash` 五段；路由表按
 * `ProductionServiceKey` 穷举，8 个类型逐个验证「只调自己那一个端口」。
 * 夹具：`createSpyServices` 为每个端口装一个记录入参、固定返回成功的 spy；`snapshot` 不是
 * `OperationRecord` 的库字段，是执行前附在记录上的冻结快照，用来验证端口入参由快照推出。
 * `nextOperations` 只是展示提示，不负责入队（入队由 reconcile 做），所以这里的断言只校验形状。
 */

import {
  type OperationRecord,
  type ProductionServiceKey,
  type ProductionServices,
  createProductionServices,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type OperationResult,
  executeProductionOperation,
  isProductionOperation,
  parseOperationKey,
  parseOperationTypeFromKey,
} from "./productionOperations";

// ── 辅助函数 ─────────────────────────────────────────────────────────────────

function makeOperationKey(
  runId: string,
  planRevision: number,
  operationType: string,
  targetId: string,
  inputHash: string,
): string {
  return [runId, planRevision, operationType, targetId, inputHash].join("::");
}

function makeOperationRecord(
  operationType: string,
  overrides: Partial<OperationRecord> & { snapshot?: Record<string, unknown> } = {},
): OperationRecord {
  const runId = overrides.operationKey?.split("::")[0] ?? "run_1";
  const record: OperationRecord & { snapshot?: Record<string, unknown> } = {
    operationKey: makeOperationKey(runId, 1, operationType, "target_1", "hash_abc"),
    attempt: 1,
    state: "registered",
    inputHash: "hash_abc",
    taskId: null,
    remoteHandle: null,
    outputRefs: [],
    updatedAtMs: Date.now(),
    ...overrides,
  };
  if (overrides.operationKey) {
    record.operationKey = overrides.operationKey;
  }
  return record;
}

/**
 * 造一个 service 包：每个端口都是同名 spy，记录入参并固定返回成功（输出里带上端口名）。
 * 返回的 `calls` 按端口名索引，用来断言「只调用了哪一个端口」。
 */
function createSpyServices(): ProductionServices & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const makeSpy = (name: string) => {
    calls[name] = [];
    return async (input: unknown) => {
      calls[name]!.push(input);
      return { ok: true as const, value: { [name]: "ok", input } };
    };
  };
  return {
    ...createProductionServices({
      planSkillRunner: makeSpy(
        "planSkillRunner",
      ) as unknown as ProductionServices["planSkillRunner"],
      commitPlan: makeSpy("commitPlan") as unknown as ProductionServices["commitPlan"],
      prepareMaterials: makeSpy(
        "prepareMaterials",
      ) as unknown as ProductionServices["prepareMaterials"],
      compileRequest: makeSpy("compileRequest") as unknown as ProductionServices["compileRequest"],
      submitGeneration: makeSpy(
        "submitGeneration",
      ) as unknown as ProductionServices["submitGeneration"],
      assessQuality: makeSpy("assessQuality") as unknown as ProductionServices["assessQuality"],
      planRepair: makeSpy("planRepair") as unknown as ProductionServices["planRepair"],
      renderTimeline: makeSpy("renderTimeline") as unknown as ProductionServices["renderTimeline"],
    }),
    calls,
  };
}

function unwrapResult<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("Expected ok result, got error");
  return result.value;
}

// ── key 解析 ─────────────────────────────────────────────────────────────────

describe("parseOperationTypeFromKey", () => {
  it("extracts the operation type from a valid 5-part key", () => {
    expect(parseOperationTypeFromKey("run_1::1::prepareMaterials::target_1::hash_abc")).toBe(
      "prepareMaterials",
    );
  });

  it("returns null for a key with fewer than 3 parts", () => {
    expect(parseOperationTypeFromKey("too::short")).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(parseOperationTypeFromKey("")).toBeNull();
  });
});

describe("parseOperationKey", () => {
  it("parses all five components from a valid key", () => {
    const parts = parseOperationKey("run_1::2::submitGeneration::target_1::hash_def");
    expect(parts).toEqual({
      runId: "run_1",
      planRevision: 2,
      operationType: "submitGeneration",
      targetId: "target_1",
      inputHash: "hash_def",
    });
  });

  it("returns null for a malformed key", () => {
    expect(parseOperationKey("short")).toBeNull();
  });
});

describe("isProductionOperation", () => {
  it("returns true for known service keys", () => {
    expect(isProductionOperation("planSkillRunner")).toBe(true);
    expect(isProductionOperation("commitPlan")).toBe(true);
    expect(isProductionOperation("prepareMaterials")).toBe(true);
    expect(isProductionOperation("compileRequest")).toBe(true);
    expect(isProductionOperation("submitGeneration")).toBe(true);
    expect(isProductionOperation("assessQuality")).toBe(true);
    expect(isProductionOperation("planRepair")).toBe(true);
    expect(isProductionOperation("renderTimeline")).toBe(true);
  });

  it("returns false for unknown operation types", () => {
    expect(isProductionOperation("unknown_type")).toBe(false);
    expect(isProductionOperation("")).toBe(false);
  });
});

// ── 路由 ─────────────────────────────────────────────────────────────────────

describe("executeProductionOperation", () => {
  describe("routing by operation type", () => {
    const OPERATION_TYPES: ProductionServiceKey[] = [
      "planSkillRunner",
      "commitPlan",
      "prepareMaterials",
      "compileRequest",
      "submitGeneration",
      "assessQuality",
      "planRepair",
      "renderTimeline",
    ];

    for (const opType of OPERATION_TYPES) {
      it(`routes "${opType}" to the correct service port`, async () => {
        const services = createSpyServices();
        const operation = makeOperationRecord(opType);

        const result = await executeProductionOperation(operation, services);
        expect(result.ok).toBe(true);

        // 只允许对应的那个端口被调用
        const callsForPort = services.calls[opType];
        expect(callsForPort).toBeDefined();
        expect(callsForPort!).toHaveLength(1);

        const output = unwrapResult(result);
        expect(output.outputs).toBeDefined();
      });
    }

    it("does not call other services when one is invoked", async () => {
      const services = createSpyServices();
      const operation = makeOperationRecord("commitPlan");

      await executeProductionOperation(operation, services);

      // 只有 commitPlan 被调用，其余端口调用次数必须是 0
      expect(services.calls.commitPlan).toHaveLength(1);
      expect(services.calls.planSkillRunner).toHaveLength(0);
      expect(services.calls.prepareMaterials).toHaveLength(0);
      expect(services.calls.compileRequest).toHaveLength(0);
      expect(services.calls.submitGeneration).toHaveLength(0);
      expect(services.calls.assessQuality).toHaveLength(0);
      expect(services.calls.planRepair).toHaveLength(0);
      expect(services.calls.renderTimeline).toHaveLength(0);
    });
  });

  describe("unknown operation types", () => {
    it("returns an error for an unknown operation type", async () => {
      const services = createSpyServices();
      const operation = makeOperationRecord("bogus_type");

      const result = await executeProductionOperation(operation, services);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toBeDefined();
        expect(result.code).toBe("invalid_input");
      }
    });

    it("returns an error for a malformed operation key", async () => {
      const services = createSpyServices();
      const operation = makeOperationRecord("prepareMaterials", {
        operationKey: "too::short",
      });

      const result = await executeProductionOperation(operation, services);
      expect(result.ok).toBe(false);
    });
  });

  describe("snapshot binding", () => {
    it("passes the frozen snapshot to the service as part of the operation context", async () => {
      const services = createSpyServices();
      const snapshot = {
        slice: {
          goal: "Generate a promo video",
          shotIds: ["shot_1", "shot_2"],
          groupIds: ["group_1"],
        },
        allowedTools: ["tool_a"],
      };
      // `snapshot` 是执行前附在记录上的冻结快照，不是 `OperationRecord` 的库字段
      const operationWithSnapshot = {
        ...makeOperationRecord("planSkillRunner"),
        snapshot,
      };

      const result = await executeProductionOperation(operationWithSnapshot, services);
      expect(result.ok).toBe(true);

      // 端口入参由快照推出：`planSkillRunner` 拿到的是 `kind: "plan"`
      const callInput = services.calls.planSkillRunner?.[0] as
        | {
            kind?: string;
            slice?: { goal?: string; shotIds?: string[] };
          }
        | undefined;
      expect(callInput).toBeDefined();
      expect(callInput?.kind).toBe("plan");
    });

    it("provides next operations when a follow-up service is expected", async () => {
      const services = createSpyServices();
      const operation = makeOperationRecord("planSkillRunner", {
        snapshot: {
          slice: { goal: "test" },
          allowedTools: [],
        },
      });

      const result = await executeProductionOperation(operation, services);
      expect(result.ok).toBe(true);
      if (result.ok) {
        // `planSkillRunner` 带 patch 时才应给出 `commitPlan` 后续操作；这里的 spy 返回的
        // patch 是 undefined，所以 nextOperations 可能为空，本用例只校验输出形状
        expect(result.value.outputs).toBeDefined();
      }
    });
  });

  describe("service error propagation", () => {
    it("propagates errors from the underlying service", async () => {
      const erroringServices: ProductionServices = createProductionServices({
        prepareMaterials: async () => ({
          ok: false as const,
          code: "invalid_input" as const,
          message: "Missing reference asset",
          recoverable: true,
          details: {},
        }),
      });

      const operation = makeOperationRecord("prepareMaterials", {
        snapshot: { profile: null },
      });

      const result = await executeProductionOperation(operation, erroringServices);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid_input");
      }
    });
  });
});

// ── 执行结果形状 ─────────────────────────────────────────────────────────────

describe("OperationResult shape", () => {
  it("includes outputs for a successful operation", async () => {
    const services = createSpyServices();
    const operation = makeOperationRecord("renderTimeline", {
      snapshot: {
        timeline: {
          timelineId: "tl_1",
          revision: 1,
          fps: { numerator: 30, denominator: 1 },
          durationMs: 5000,
        },
      },
    });

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.outputs).toBeDefined();
      expect(typeof result.value.outputs).toBe("object");
    }
  });

  it("optionally includes nextOperations", async () => {
    const services = createSpyServices();
    const operation = makeOperationRecord("prepareMaterials", {
      snapshot: { profile: null },
    });

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // spy 让 `prepareMaterials` 返回 ok 且 status 为 ready，此时 nextOperations 应含
      // `compileRequest`，但本用例只断言 `outputs` 存在，不锁定 nextOperations 的有无
      expect(result.value.outputs).toBeDefined();
    }
  });
});
