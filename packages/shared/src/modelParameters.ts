/**
 * 模型专属参数：声明挂在图片 / 视频 `ModelDef` 的 `parameters` 上，不挂能力 profile。
 *
 * 一条规格同时回答三件事：产品侧用哪个键（`key`）、线上请求体用哪个键（`wireKey`）、
 * 凭什么相信这个模型接受它（`evidence`）。没有证据（`null`）的规格不呈现、提交即拒。
 * 本模块只放 schema、投影与校验，不读写任何调用方数据。
 */
import { z } from "zod";
import { type CreationGenerationMode, CreationGenerationModeSchema } from "./generationRecipe.js";

/** 产品侧参数键：配方与表单使用，与线上键名解耦。 */
const ModelParameterKeySchema = z.string().regex(/^[a-z][a-zA-Z0-9]{0,47}$/);

/** 请求体顶层键名：只允许小写下划线，防止注入嵌套路径。 */
const ModelParameterWireKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** 三语文案键：必须落在 `generation.modelParams.*` 命名空间，由守卫测试核对三语字典。 */
const ModelParameterLabelKeySchema = z.string().regex(/^generation\.modelParams\.[A-Za-z0-9_.]+$/);

/** 证据：契约测试（`<测试文件路径>#<it 名称>`）或部署证据记录的仓内路径。 */
const ModelParameterEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("contract_test"), ref: z.string().min(1).max(300) }).strict(),
  z.object({ kind: z.literal("deployment"), ref: z.string().min(1).max(300) }).strict(),
]);

/** 四种类型共有的字段。 */
const Common = {
  key: ModelParameterKeySchema,
  wireKey: ModelParameterWireKeySchema,
  labelKey: ModelParameterLabelKeySchema,
  helpKey: ModelParameterLabelKeySchema.optional(),
  /** 只在这些生成模式下有效；省略 = 与模式无关。 */
  modes: z.array(CreationGenerationModeSchema).min(1).optional(),
  /** 封闭条件集：`native_audio` = 只有请求原生音轨时才可发送。 */
  appliesWhen: z.enum(["native_audio"]).optional(),
  /** null = 未核实：不呈现、提交即拒。必须显式给出，不接受缺省。 */
  evidence: ModelParameterEvidenceSchema.nullable(),
};

/** 单条参数规格：枚举 / 布尔 / 整数 / 小数四选一，字段严格。 */
export const ModelParameterSpecSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...Common,
      type: z.literal("enum"),
      options: z
        .array(
          z
            .object({ value: z.string().min(1).max(64), labelKey: ModelParameterLabelKeySchema })
            .strict(),
        )
        .min(2)
        .max(16),
      default: z.string(),
    })
    .strict(),
  z.object({ ...Common, type: z.literal("boolean"), default: z.boolean() }).strict(),
  z
    .object({
      ...Common,
      type: z.literal("integer"),
      min: z.number().int(),
      max: z.number().int(),
      step: z.number().int().positive(),
      default: z.number().int(),
    })
    .strict(),
  z
    .object({
      ...Common,
      type: z.literal("number"),
      min: z.number().finite(),
      max: z.number().finite(),
      step: z.number().positive(),
      default: z.number().finite(),
    })
    .strict(),
]);

/** 一条参数规格的推断类型。 */
export type ModelParameterSpec = z.infer<typeof ModelParameterSpecSchema>;

/** 浮点步长对齐的容忍度（相对步长的比例）。 */
const STEP_TOLERANCE = 1e-9;

/** 值是否落在 `[min, max]` 内且相对 `min` 按 `step` 对齐。 */
function isAlignedInRange(
  value: number,
  spec: { min: number; max: number; step: number },
): boolean {
  if (value < spec.min || value > spec.max) return false;
  const steps = (value - spec.min) / spec.step;
  return Math.abs(steps - Math.round(steps)) <= STEP_TOLERANCE;
}

/** 校验一条规格的默认值是否合法；不合法返回原因，合法返回 null。 */
function defaultProblem(spec: ModelParameterSpec): string | null {
  if (spec.type === "enum") {
    const values = spec.options.map((option) => option.value);
    if (new Set(values).size !== values.length) return "options contain duplicate values";
    return values.includes(spec.default) ? null : "default is not one of the options";
  }
  if (spec.type === "integer" || spec.type === "number") {
    if (spec.min > spec.max) return "min is greater than max";
    return isAlignedInRange(spec.default, spec)
      ? null
      : "default is out of range or not aligned to step";
  }
  return null;
}

/** 一个模型的参数规格列表：最多 16 条，key 与 wireKey 各自唯一，默认值全部合法。 */
export const ModelParameterSpecListSchema = z
  .array(ModelParameterSpecSchema)
  .max(16)
  .superRefine((specs, context) => {
    const keys = new Set<string>();
    const wireKeys = new Set<string>();
    specs.forEach((spec, index) => {
      if (keys.has(spec.key)) {
        context.addIssue({ code: "custom", path: [index, "key"], message: "duplicate key" });
      }
      keys.add(spec.key);
      if (wireKeys.has(spec.wireKey)) {
        context.addIssue({
          code: "custom",
          path: [index, "wireKey"],
          message: "duplicate wireKey",
        });
      }
      wireKeys.add(spec.wireKey);
      const problem = defaultProblem(spec);
      if (problem) context.addIssue({ code: "custom", path: [index, "default"], message: problem });
    });
  });

/** 给客户端的投影：剥掉线上键名与证据。 */
export type VisibleModelParameterSpec = Omit<ModelParameterSpec, "wireKey" | "evidence">;

/** 配方与表单里的参数取值：键为产品侧参数键，最多 16 个。 */
export const ModelParameterValuesSchema = z
  .record(
    ModelParameterKeySchema,
    z.union([z.string().min(1).max(64), z.number().finite(), z.boolean()]),
  )
  .refine((values) => Object.keys(values).length <= 16, "model_parameters_too_many");

/** 参数取值的推断类型。 */
export type ModelParameterValues = z.infer<typeof ModelParameterValuesSchema>;

/** 冻结形态：已校验、已带线上键名，按 `key` 排序。 */
export const AppliedModelParameterSchema = z
  .object({
    key: ModelParameterKeySchema,
    wireKey: ModelParameterWireKeySchema,
    value: z.union([z.string(), z.number(), z.boolean()]),
  })
  .strict();

/** 冻结参数的推断类型。 */
export type AppliedModelParameter = z.infer<typeof AppliedModelParameterSchema>;

/** 参数校验冲突码；与能力冲突码同一命名空间，接入 `GenerationCapabilityConflictCodeSchema` 时直接并入。 */
export type ModelParameterConflictCode =
  | "model_parameter_unknown"
  | "model_parameter_mode_unsupported"
  | "model_parameter_invalid_value"
  | "model_parameter_condition_unmet";

/** 与 `GenerationCapabilityConflict` 同形的冲突，保持可序列化供界面翻译并定位到字段。 */
export interface ModelParameterConflict {
  code: ModelParameterConflictCode;
  path: readonly (string | number)[];
  messageKey: string;
  actual?: string | number;
  allowed?: readonly (string | number)[];
}

/** 构造冲突；`path` 固定为 `["modelParameters", key]`。 */
function parameterConflict(
  code: ModelParameterConflictCode,
  key: string,
  details: Pick<ModelParameterConflict, "actual" | "allowed"> = {},
): ModelParameterConflict {
  return {
    code,
    path: ["modelParameters", key],
    messageKey: `generation.capability.${code}`,
    ...details,
  };
}

/** 规格在给定模式下是否适用；`mode` 为 null 时带 `modes` 的规格都不适用。 */
function appliesToMode(
  spec: { modes?: readonly CreationGenerationMode[] },
  mode: CreationGenerationMode | null,
): boolean {
  if (!spec.modes) return true;
  return mode !== null && spec.modes.includes(mode);
}

/**
 * 模型当前对客户端可见的参数规格：已核实（`evidence` 非 null）、按模式过滤、剥掉线上键名与证据。
 *
 * `mode` 省略且未要求 `modeAgnosticOnly` 时不按模式过滤；制作页没有生成模式，传 `modeAgnosticOnly`
 * 只拿不限模式的规格。`model` 取结构类型，旧定义缺 `parameters` 视为空。
 */
export function visibleModelParameterSpecs(
  model: { parameters?: readonly ModelParameterSpec[] },
  opts: { mode?: CreationGenerationMode; modeAgnosticOnly?: boolean },
): VisibleModelParameterSpec[] {
  const visible: VisibleModelParameterSpec[] = [];
  for (const spec of model.parameters ?? []) {
    if (spec.evidence === null) continue;
    if (opts.modeAgnosticOnly && spec.modes) continue;
    if (opts.mode !== undefined && !appliesToMode(spec, opts.mode)) continue;
    const { wireKey: _wireKey, evidence: _evidence, ...projection } = spec;
    visible.push(projection);
  }
  return visible;
}

/** 只保留可见且适用于当前模式的键；返回被丢掉的键名（升序），换模型或换模式时用。 */
export function pruneModelParameters(
  values: ModelParameterValues,
  visible: readonly VisibleModelParameterSpec[],
  mode: CreationGenerationMode | null,
): { kept: ModelParameterValues; droppedKeys: string[] } {
  const allowed = new Set(
    visible.filter((spec) => appliesToMode(spec, mode)).map((spec) => spec.key),
  );
  const kept: ModelParameterValues = {};
  const droppedKeys: string[] = [];
  for (const key of Object.keys(values).sort()) {
    const value = values[key];
    if (allowed.has(key) && value !== undefined) kept[key] = value;
    else droppedKeys.push(key);
  }
  return { kept, droppedKeys };
}

/** 单个取值是否符合规格的类型、范围、步长与选项。 */
function valueMatchesSpec(value: string | number | boolean, spec: ModelParameterSpec): boolean {
  switch (spec.type) {
    case "enum":
      return typeof value === "string" && spec.options.some((option) => option.value === value);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value) && isAlignedInRange(value, spec);
    case "number":
      return typeof value === "number" && Number.isFinite(value) && isAlignedInRange(value, spec);
  }
}

/** 取值不合规时给界面展示的允许值：枚举给选项，数值给 `[min, max]`，布尔不给。 */
function allowedValues(spec: ModelParameterSpec): readonly (string | number)[] | undefined {
  if (spec.type === "enum") return spec.options.map((option) => option.value);
  if (spec.type === "integer" || spec.type === "number") return [spec.min, spec.max];
  return undefined;
}

/**
 * 校验一组参数取值，返回全部冲突（按键名升序，空数组表示通过）。
 *
 * 客户端与服务端共用：服务端是裁决方，客户端只用它做即时提示。`specs` 是完整规格（含 `evidence`），
 * 证据为 null 的规格按「未声明」处理。
 */
export function validateModelParameterValues(input: {
  values: ModelParameterValues;
  specs: readonly ModelParameterSpec[];
  mode: CreationGenerationMode | null;
  nativeAudio: boolean;
}): ModelParameterConflict[] {
  const conflicts: ModelParameterConflict[] = [];
  for (const key of Object.keys(input.values).sort()) {
    const value = input.values[key];
    const spec = input.specs.find(
      (candidate) => candidate.key === key && candidate.evidence !== null,
    );
    if (!spec || value === undefined) {
      conflicts.push(parameterConflict("model_parameter_unknown", key));
      continue;
    }
    if (!appliesToMode(spec, input.mode)) {
      conflicts.push(
        parameterConflict("model_parameter_mode_unsupported", key, {
          ...(input.mode !== null ? { actual: input.mode } : {}),
          ...(spec.modes ? { allowed: spec.modes } : {}),
        }),
      );
      continue;
    }
    if (spec.appliesWhen === "native_audio" && !input.nativeAudio) {
      conflicts.push(parameterConflict("model_parameter_condition_unmet", key));
      continue;
    }
    if (!valueMatchesSpec(value, spec)) {
      const allowed = allowedValues(spec);
      conflicts.push(
        parameterConflict("model_parameter_invalid_value", key, {
          actual: typeof value === "boolean" ? String(value) : value,
          ...(allowed ? { allowed } : {}),
        }),
      );
    }
  }
  return conflicts;
}

/**
 * 把已通过校验的取值转成冻结形态：按 `key` 排序，带上线上键名。
 *
 * 只输出有已核实规格的键；调用方应先 {@link validateModelParameterValues}，这里不再报错。
 */
export function appliedModelParameters(
  values: ModelParameterValues,
  specs: readonly ModelParameterSpec[],
): AppliedModelParameter[] {
  const applied: AppliedModelParameter[] = [];
  for (const key of Object.keys(values).sort()) {
    const value = values[key];
    const spec = specs.find((candidate) => candidate.key === key && candidate.evidence !== null);
    if (spec && value !== undefined) applied.push({ key, wireKey: spec.wireKey, value });
  }
  return applied;
}
