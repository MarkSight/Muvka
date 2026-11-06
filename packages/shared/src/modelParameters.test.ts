import { describe, expect, it } from "vitest";
import {
  AppliedModelParameterSchema,
  type ModelParameterSpec,
  ModelParameterSpecListSchema,
  ModelParameterSpecSchema,
  ModelParameterValuesSchema,
  appliedModelParameters,
  pruneModelParameters,
  validateModelParameterValues,
  visibleModelParameterSpecs,
} from "./modelParameters.js";

const evidence = {
  kind: "contract_test",
  ref: "packages/providers/src/x.test.ts#sends it",
} as const;

const enumSpec = {
  key: "motionStyle",
  wireKey: "motion_style",
  labelKey: "generation.modelParams.motionStyle",
  type: "enum",
  options: [
    { value: "calm", labelKey: "generation.modelParams.motionStyle.calm" },
    { value: "bold", labelKey: "generation.modelParams.motionStyle.bold" },
  ],
  default: "calm",
  evidence,
} as const;

const boolSpec = {
  key: "cameraLock",
  wireKey: "camera_lock",
  labelKey: "generation.modelParams.cameraLock",
  type: "boolean",
  default: false,
  modes: ["text", "first"],
  evidence,
} as const;

const intSpec = {
  key: "seedStrength",
  wireKey: "seed_strength",
  labelKey: "generation.modelParams.seedStrength",
  type: "integer",
  min: 0,
  max: 10,
  step: 2,
  default: 4,
  appliesWhen: "native_audio",
  evidence,
} as const;

const numSpec = {
  key: "guidance",
  wireKey: "guidance",
  labelKey: "generation.modelParams.guidance",
  type: "number",
  min: 0,
  max: 1,
  step: 0.1,
  default: 0.5,
  evidence: null,
} as const;

const specs: ModelParameterSpec[] = [enumSpec, boolSpec, intSpec, numSpec].map((spec) =>
  ModelParameterSpecSchema.parse(spec),
);

describe("ModelParameterSpecSchema", () => {
  it("接受四种类型的规格，evidence 可为 null（未核实）", () => {
    expect(specs).toHaveLength(4);
    expect(specs[3]?.evidence).toBeNull();
  });

  it("拒绝多余字段、非法 wireKey 与非 generation.modelParams 命名空间的文案键", () => {
    expect(ModelParameterSpecSchema.safeParse({ ...boolSpec, extra: 1 }).success).toBe(false);
    for (const wireKey of ["Camera", "a.b", "a[0]", "1abc", "a-b", ""]) {
      expect(ModelParameterSpecSchema.safeParse({ ...boolSpec, wireKey }).success).toBe(false);
    }
    expect(ModelParameterSpecSchema.safeParse({ ...boolSpec, labelKey: "other.key" }).success).toBe(
      false,
    );
  });

  it("拒绝 evidence 缺失（必须显式给出 null 或证据）", () => {
    const { evidence: _evidence, ...withoutEvidence } = boolSpec;
    expect(ModelParameterSpecSchema.safeParse(withoutEvidence).success).toBe(false);
  });
});

describe("ModelParameterSpecListSchema", () => {
  it("拒绝重复 key、重复 wireKey", () => {
    expect(
      ModelParameterSpecListSchema.safeParse([boolSpec, { ...intSpec, key: "cameraLock" }]).success,
    ).toBe(false);
    expect(
      ModelParameterSpecListSchema.safeParse([boolSpec, { ...intSpec, wireKey: "camera_lock" }])
        .success,
    ).toBe(false);
  });

  it("拒绝越界默认值、未对齐步长的默认值、不在选项里的默认值、重复选项", () => {
    expect(ModelParameterSpecListSchema.safeParse([{ ...intSpec, default: 12 }]).success).toBe(
      false,
    );
    expect(ModelParameterSpecListSchema.safeParse([{ ...intSpec, default: 3 }]).success).toBe(
      false,
    );
    expect(ModelParameterSpecListSchema.safeParse([{ ...enumSpec, default: "wild" }]).success).toBe(
      false,
    );
    expect(
      ModelParameterSpecListSchema.safeParse([
        {
          ...enumSpec,
          options: [enumSpec.options[0], enumSpec.options[0]],
        },
      ]).success,
    ).toBe(false);
  });

  it("拒绝 min 大于 max，最多 16 条", () => {
    expect(
      ModelParameterSpecListSchema.safeParse([{ ...intSpec, min: 8, max: 2, default: 4 }]).success,
    ).toBe(false);
    const many = Array.from({ length: 17 }, (_, index) => ({
      ...boolSpec,
      key: `flag${index}`,
      wireKey: `flag_${index}`,
    }));
    expect(ModelParameterSpecListSchema.safeParse(many).success).toBe(false);
  });

  it("number 默认值按步长对齐时容忍浮点误差", () => {
    expect(ModelParameterSpecListSchema.safeParse([{ ...numSpec, default: 0.3 }]).success).toBe(
      true,
    );
  });
});

describe("visibleModelParameterSpecs", () => {
  it("剥掉 wireKey 与 evidence，过滤 evidence 为 null 的规格", () => {
    const visible = visibleModelParameterSpecs({ parameters: specs }, {});
    expect(visible.map((spec) => spec.key)).toEqual(["motionStyle", "cameraLock", "seedStrength"]);
    for (const spec of visible) {
      expect(spec).not.toHaveProperty("wireKey");
      expect(spec).not.toHaveProperty("evidence");
    }
  });

  it("按模式过滤；modeAgnosticOnly 只留不限模式的规格；旧定义缺 parameters 视为空", () => {
    expect(
      visibleModelParameterSpecs({ parameters: specs }, { mode: "last" }).map((spec) => spec.key),
    ).toEqual(["motionStyle", "seedStrength"]);
    expect(
      visibleModelParameterSpecs({ parameters: specs }, { mode: "text" }).map((spec) => spec.key),
    ).toEqual(["motionStyle", "cameraLock", "seedStrength"]);
    expect(
      visibleModelParameterSpecs({ parameters: specs }, { modeAgnosticOnly: true }).map(
        (spec) => spec.key,
      ),
    ).toEqual(["motionStyle", "seedStrength"]);
    expect(visibleModelParameterSpecs({}, {})).toEqual([]);
  });
});

describe("pruneModelParameters", () => {
  const visible = visibleModelParameterSpecs({ parameters: specs }, {});

  it("丢弃不可见键与当前模式不适用的键，返回被丢键名", () => {
    const result = pruneModelParameters(
      { motionStyle: "bold", cameraLock: true, guidance: 0.2, ghost: 1 },
      visible,
      "last",
    );
    expect(result.kept).toEqual({ motionStyle: "bold" });
    expect(result.droppedKeys).toEqual(["cameraLock", "ghost", "guidance"]);
  });

  it("mode 为 null 时带 modes 的规格一律丢弃", () => {
    const result = pruneModelParameters({ cameraLock: true, motionStyle: "calm" }, visible, null);
    expect(result.kept).toEqual({ motionStyle: "calm" });
    expect(result.droppedKeys).toEqual(["cameraLock"]);
  });
});

describe("validateModelParameterValues", () => {
  const run = (
    values: Record<string, string | number | boolean>,
    options: { mode?: "text" | "last" | null; nativeAudio?: boolean } = {},
  ) =>
    validateModelParameterValues({
      values,
      specs,
      mode: options.mode === undefined ? "text" : options.mode,
      nativeAudio: options.nativeAudio ?? true,
    });

  it("合法值无冲突", () => {
    expect(run({ motionStyle: "bold", cameraLock: true, seedStrength: 6 })).toEqual([]);
  });

  it("未声明或未核实的键 -> model_parameter_unknown", () => {
    const conflicts = run({ ghost: 1, guidance: 0.5 });
    expect(conflicts.map((conflict) => conflict.code)).toEqual([
      "model_parameter_unknown",
      "model_parameter_unknown",
    ]);
    expect(conflicts[0]?.path).toEqual(["modelParameters", "ghost"]);
    expect(conflicts[0]?.messageKey).toBe("generation.capability.model_parameter_unknown");
  });

  it("模式不在 modes 内，或 mode 为 null 而规格带 modes -> model_parameter_mode_unsupported", () => {
    expect(run({ cameraLock: true }, { mode: "last" })[0]?.code).toBe(
      "model_parameter_mode_unsupported",
    );
    expect(run({ cameraLock: true }, { mode: null })[0]?.code).toBe(
      "model_parameter_mode_unsupported",
    );
  });

  it("appliesWhen native_audio 而未请求原生音轨 -> model_parameter_condition_unmet", () => {
    expect(run({ seedStrength: 4 }, { nativeAudio: false })[0]?.code).toBe(
      "model_parameter_condition_unmet",
    );
  });

  it("类型、范围、步长、选项不符 -> model_parameter_invalid_value 且带 allowed", () => {
    const enumConflict = run({ motionStyle: "wild" })[0];
    expect(enumConflict).toMatchObject({
      code: "model_parameter_invalid_value",
      allowed: ["calm", "bold"],
      actual: "wild",
    });
    expect(run({ seedStrength: 5 })[0]).toMatchObject({
      code: "model_parameter_invalid_value",
      allowed: [0, 10],
    });
    expect(run({ seedStrength: 12 })[0]?.code).toBe("model_parameter_invalid_value");
    expect(run({ seedStrength: 2.5 })[0]?.code).toBe("model_parameter_invalid_value");
    expect(run({ cameraLock: "yes" })[0]?.code).toBe("model_parameter_invalid_value");
    expect(run({ motionStyle: 1 })[0]?.code).toBe("model_parameter_invalid_value");
  });
});

describe("appliedModelParameters", () => {
  it("按 key 排序输出冻结形态，只含已核实且有值的规格", () => {
    const applied = appliedModelParameters(
      { seedStrength: 6, motionStyle: "bold", guidance: 0.2, ghost: 1 },
      specs,
    );
    expect(applied).toEqual([
      { key: "motionStyle", wireKey: "motion_style", value: "bold" },
      { key: "seedStrength", wireKey: "seed_strength", value: 6 },
    ]);
    for (const entry of applied)
      expect(AppliedModelParameterSchema.safeParse(entry).success).toBe(true);
  });
});

describe("ModelParameterValuesSchema", () => {
  it("接受 string / number / boolean，最多 16 个键，拒绝空串与非有限数", () => {
    expect(ModelParameterValuesSchema.safeParse({ a: "x", b: 1, c: true }).success).toBe(true);
    expect(ModelParameterValuesSchema.safeParse({ a: "" }).success).toBe(false);
    expect(ModelParameterValuesSchema.safeParse({ a: Number.POSITIVE_INFINITY }).success).toBe(
      false,
    );
    const seventeen = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`k${index}`, 1]),
    );
    expect(ModelParameterValuesSchema.safeParse(seventeen).success).toBe(false);
  });
});
