/**
 * 模型专属参数的请求体写入：把冻结后的 `{ key, wireKey, value }` 列表写进传输的请求体顶层。
 *
 * 数据通道：宿主冻结已校验的参数（`AppliedModelParameter[]`）→ 各传输 body builder 末尾调用本函数
 * → 请求体出现 `wireKey: value`。校验与冻结在宿主侧完成，这里只做最后一道机械防线：
 * 撞到保留键或 builder 已写的键一律抛错，绝不覆盖；原生音轨条件不满足也抛错，不静默丢弃
 * （走到这里说明上游校验被绕过，属程序错误）。
 */
import type { AppliedModelParameter } from "@muvka/shared";

/** 参数写入失败的两个原因。 */
export type ModelParameterWireErrorCode =
  | "model_parameter_reserved_key"
  | "model_parameter_condition_unmet";

/** 参数无法写入请求体；永不重试，重试只会得到同样的结果。 */
export class ModelParameterWireError extends Error {
  readonly code: ModelParameterWireErrorCode;
  readonly retry = { retry: false } as const;

  constructor(code: ModelParameterWireErrorCode, message: string) {
    super(message);
    this.name = "ModelParameterWireError";
    this.code = code;
  }
}

/** 通用 / 图片同步传输之外，写入点所需的运行条件。 */
export interface ModelParameterWireContext {
  /** 本次请求是否请求原生音轨。 */
  nativeAudio: boolean;
  /** 声明了 `appliesWhen: "native_audio"` 的线上键；`nativeAudio` 为 false 时出现即抛错。 */
  nativeAudioWireKeys?: ReadonlySet<string>;
}

/**
 * 图片同步传输 builder 可能写出的全部顶层键；
 * 与 `workers.ts` 的 `runOpenAiImageJob` 调用点逐项对应，改一处两处同步。
 */
export const IMAGE_SYNC_RESERVED_BODY_KEYS: ReadonlySet<string> = new Set([
  "model",
  "prompt",
  "size",
  "n",
  "image",
  "response_format",
  "negative_prompt",
]);

/**
 * 把已冻结参数写入请求体顶层。
 *
 * `applied` 缺省或为空时什么也不做，所以没有声明参数的调用方请求体与改动前逐字节一致。
 * 同一批里线上键重复同样按撞键处理。
 */
export function applyModelParameters(
  body: Record<string, unknown>,
  applied: readonly AppliedModelParameter[] | undefined,
  reserved: ReadonlySet<string>,
  ctx: ModelParameterWireContext,
): void {
  if (!applied || applied.length === 0) return;
  for (const parameter of applied) {
    if (reserved.has(parameter.wireKey) || Object.hasOwn(body, parameter.wireKey)) {
      throw new ModelParameterWireError(
        "model_parameter_reserved_key",
        `Model parameter ${parameter.key} collides with request body key ${parameter.wireKey}`,
      );
    }
    if (!ctx.nativeAudio && ctx.nativeAudioWireKeys?.has(parameter.wireKey)) {
      throw new ModelParameterWireError(
        "model_parameter_condition_unmet",
        `Model parameter ${parameter.key} requires native audio, which this request disables`,
      );
    }
    body[parameter.wireKey] = parameter.value;
  }
}
