/**
 * 素材适配引擎：把用户按 role 标记的素材投影到目标 API 的声明式 `InputContract` 上，
 * 产出该 API 要的精确 payload，并记录被削减、被贴合、放不下的部分。
 *
 * 不变量：
 *   1. 绝不补满。只发用户真正提供的素材，再受用户显式请求封顶——用户只要 1 张参考图，
 *      哪怕模型能收 9 张也只发 1 张。
 *   2. 不向终端用户暴露内部细节。`coercions`/`gaps`/`dropped` 是开发与 agent 的诊断信息，
 *      界面只呈现粗粒度状态，不展示这些原始字符串。
 */

import type {
  ContractSlot,
  GenerationIntent,
  InputContract,
  IntentMaterial,
  OutputContract,
  SlotRole,
} from "@markartland/shared";

/**
 * 一次投影的结果：`payload` 是要发出去的请求体，其余字段是诊断。
 *
 * `gaps`/`coercions`/`honored`/`dropped` 都是给人（开发、agent、日志）读的，界面不直接展示；
 * `feasible` 只表示「必填素材齐不齐」，不代表别的校验都过。
 */
export interface ProjectionResult {
  /** 该 API 的最终请求体；键名由契约的 `scalarFields` 指定。 */
  payload: Record<string, unknown>;
  /** 用户没有素材的 required role → 上游据此补一个准备步骤或直接拒绝。 */
  gaps: SlotRole[];
  /** 为了适配 API 而被削减或吸附掉的部分（有损，不是用户本意）。 */
  coercions: string[];
  /** 因为用户主动要得少而做的削减（无损，不记为 coercions）。 */
  honored: string[];
  /** 用户提供了、但这个 API 没有对应 slot 的素材。 */
  dropped: SlotRole[];
  /** 有 required slot 没填满时为 false；`prepFillable` 的槽位同样计入，由上游自行补救。 */
  feasible: boolean;
}

function materialFor(intent: GenerationIntent, role: SlotRole): IntentMaterial[] {
  return intent.material.filter((m) => m.role === role);
}

/**
 * 按契约声明的 `as` 把一个 slot 的素材编码成 API 要的形状：
 * 数组型原样透传，`number` 取第一项做数值转换，其余取第一项。
 */
function encode(items: IntentMaterial[], as: ContractSlot["as"]): unknown {
  const values = items.map((i) => i.value);
  switch (as) {
    case "url_array":
    case "base64_array":
      return values;
    case "number":
      return Number(values[0]);
    default:
      return values[0];
  }
}

/** 把 `w:h` 形式的比例解析成数值（w/h）；解析不出来返回 null，调用方按「没请求比例」处理。 */
function ratioValue(ratio: string): number | null {
  const [w, h] = ratio.split(":").map(Number);
  if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  return w / h;
}

/**
 * 把请求的画幅吸附到 API 允许的集合里：支持就原样返回，否则取数值上最接近的一个（不是简单取第一个）。
 * 目标画幅不在 API 支持范围内时这一步决定结果——例如 4:1 的角色三视图在 {1:1,9:16,16:9,3:4,4:3}
 * 里吸附到最宽的 16:9，而不是一个正方形。只有比例解析不出来时才退回第一个允许值。
 */
function snapAspect(
  requested: string | null,
  allowed: string[],
  coercions: string[],
): string | undefined {
  if (allowed.length === 0) return requested ?? undefined;
  if (requested && allowed.includes(requested)) return requested;
  const want = requested ? ratioValue(requested) : null;
  let fallback = allowed[0];
  if (want !== null) {
    let best = Number.POSITIVE_INFINITY;
    for (const candidate of allowed) {
      const value = ratioValue(candidate);
      if (value === null) continue;
      const distance = Math.abs(value - want);
      if (distance < best) {
        best = distance;
        fallback = candidate;
      }
    }
  }
  if (requested) coercions.push(`aspect ${requested} not supported, using ${fallback}`);
  return fallback;
}

/**
 * 时长与分辨率必须成对吸附：先按请求分辨率在 `durationResolution` 里找条目（找不到取第一条），
 * 再在该条目允许的时长里取最接近的一个。两者不能分开取，否则会组合出 API 不接受的分辨率×时长搭配。
 */
function snapDurationResolution(
  intent: GenerationIntent,
  contract: InputContract,
  coercions: string[],
): { duration?: number; resolution?: string } {
  const map = contract.durationResolution;
  if (map.length === 0) {
    return {
      duration: intent.durationSec ?? undefined,
      resolution: intent.resolution ?? undefined,
    };
  }
  const wantRes = (intent.resolution ?? "").toLowerCase();
  const entry = map.find((e) => e.resolution.some((r) => r.toLowerCase() === wantRes)) ?? map[0];
  if (!entry) {
    return {
      duration: intent.durationSec ?? undefined,
      resolution: intent.resolution ?? undefined,
    };
  }
  const resolution =
    entry.resolution.find((r) => r.toLowerCase() === wantRes) ?? entry.resolution[0];
  if (intent.resolution && resolution?.toLowerCase() !== wantRes) {
    coercions.push(`resolution ${intent.resolution} not available, using ${resolution}`);
  }
  const wantDur = intent.durationSec ?? entry.duration[0] ?? 0;
  const seed = entry.duration[0] ?? wantDur;
  const duration = entry.duration.includes(wantDur)
    ? wantDur
    : entry.duration.reduce(
        (a, b) => (Math.abs(b - wantDur) < Math.abs(a - wantDur) ? b : a),
        seed,
      );
  if (duration !== wantDur) {
    coercions.push(`duration ${wantDur}s not available at ${resolution}, using ${duration}s`);
  }
  return { duration, resolution };
}

/**
 * 把 intent 投影到 contract 上，返回 payload 与诊断信息。纯函数，不改输入。
 *
 * 步骤顺序固定（削减记账依赖这个顺序）：
 *   1. 按 role 填每个 slot，实际数量 = min(提供数, 用户在 `maxByRole` 里的上限, slot 容量)；
 *   2. 登记没有任何 slot 消费的素材（`dropped`）；
 *   3. 标量：prompt 一律写入（空串也写），负向提示只在契约声明了字段且确实有内容时才写，
 *      画幅/时长/分辨率按各自取值域吸附；
 *   4. 音频三态：契约为 `true` 时始终请求，`"optional"` 时只看用户的 `wantsVoice`。
 *
 * 任一 required slot 没填满都会让 `feasible` 为 false，但 payload 照样返回——拒还是补由调用方决定。
 */
export function project(intent: GenerationIntent, contract: InputContract): ProjectionResult {
  const payload: Record<string, unknown> = {};
  const gaps: SlotRole[] = [];
  const coercions: string[] = [];
  const honored: string[] = [];
  const dropped: SlotRole[] = [];
  const sf = contract.scalarFields;

  // 1. 按 role 把我们的素材填进 API 声明的每个 slot
  for (const slot of contract.slots) {
    const have = materialFor(intent, slot.role);
    const userCeiling = intent.request.maxByRole[slot.role] ?? have.length;

    // 实际数量 = min(提供数, 用户上限, API 容量)
    const afterUser = Math.min(have.length, userCeiling);
    const effective = Math.min(afterUser, slot.max);

    if (effective < slot.min) {
      if (slot.required && !slot.prepFillable) gaps.push(slot.role);
      else if (slot.required) gaps.push(slot.role); // 可补的槽位也算 gap，只是上游有办法补
      continue;
    }

    const picked = have.slice(0, effective);
    if (picked.length < have.length) {
      // 分清是用户自己要得少，还是 API 容量卡掉了
      if (afterUser < have.length)
        honored.push(`${slot.role}: using ${picked.length} per user request`);
      else
        coercions.push(`${slot.role}: api accepts ${slot.max}, dropped ${have.length - slot.max}`);
    }
    if (picked.length > 0) payload[slot.field] = encode(picked, slot.as);
  }

  // 2. 有素材但没有任何 slot 消费 → 这个 API 用不上
  const slotRoles = new Set(contract.slots.map((s) => s.role));
  for (const role of new Set(intent.material.map((m) => m.role)))
    if (!slotRoles.has(role)) dropped.push(role);

  // 3. 标量：prompt 透传 + 取值域吸附
  payload[sf.prompt] = intent.content.text;
  // 只有契约声明了负向提示字段、且确实有内容时才写；没有该字段的 API（多数异步图像 API）永远收不到它。
  if (sf.negative && intent.content.negative) payload[sf.negative] = intent.content.negative;
  const aspect = snapAspect(intent.aspect, contract.aspectRatios, coercions);
  if (aspect !== undefined) payload[sf.aspect] = aspect;
  const dr = snapDurationResolution(intent, contract, coercions);
  if (dr.duration !== undefined) payload[sf.duration] = dr.duration;
  if (dr.resolution !== undefined) payload[sf.resolution] = dr.resolution;

  // 4. 音频三态：只在 API 支持、且用户想要时才请求
  if (contract.audio === true) payload.generate_audio = true;
  else if (contract.audio === "optional" && intent.request.wantsVoice)
    payload.generate_audio = true;

  return { payload, gaps, coercions, honored, dropped, feasible: gaps.length === 0 };
}

// ── 宽容的响应读取 ────────────────────────────────────────────────────────────────

/**
 * 按 `a.b[0].c` 形式的路径取值：`[n]` 会归一成 `.n` 再逐段下钻。
 * 路径为空、中途取到非对象、或键不存在都返回 undefined，不抛异常。
 */
export function readByPath(obj: unknown, path: string): unknown {
  if (obj == null || !path) return undefined;
  const norm = path.replace(/\[(\d+)\]/g, ".$1");
  return norm.split(".").reduce<unknown>((acc, key) => {
    if (acc == null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

/**
 * 依次尝试多个路径，返回第一个既非 `undefined`/`null` 也非空串的值；三者都算「取不到」，
 * 避免把空串当成合法值往上返回。全落空返回 undefined。
 */
export function pickFirstPath(obj: unknown, paths: string[]): unknown {
  for (const p of paths) {
    const v = readByPath(obj, p);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/**
 * 轮询结果的三种状态。`succeeded` 允许没有 `resultUrl`（异步 API 可能先回成功状态、
 * 产物 URL 稍后才有）；`failed` 一定带可读的 error 文本。
 */
export type PollOutcome =
  | { state: "running" }
  | { state: "succeeded"; resultUrl?: string }
  | { state: "failed"; error: string };

/**
 * 按声明的 `OutputContract` 解读一次轮询/提交响应。
 *
 * 先按 `statusPaths` 取状态（取不到按 `running`），再与 `failValues`、`doneValues` 比较——
 * 比较前已转小写，因此契约里的这两个数组必须写小写。
 * 另外，响应里已出现结果路径且不再带任务 id 也算成功（同步 API 一次返回产物）。
 * 认不出的状态一律按 `running` 返回，让轮询继续，不把未知状态当失败。
 */
export function readResult(data: unknown, contract: OutputContract): PollOutcome {
  const status = String(pickFirstPath(data, contract.statusPaths) ?? "running").toLowerCase();
  if (contract.failValues.includes(status)) {
    return {
      state: "failed",
      error: String(pickFirstPath(data, contract.errorPaths) ?? "generation failed"),
    };
  }
  const url = pickFirstPath(data, contract.resultPaths);
  if (contract.doneValues.includes(status) || (url && !pickFirstPath(data, contract.taskIdPaths))) {
    return { state: "succeeded", resultUrl: url ? String(url) : undefined };
  }
  return { state: "running" };
}

/** 按 `taskIdPaths` 取出任务 id 并转成字符串；没有返回 undefined。 */
export function extractTaskId(data: unknown, contract: OutputContract): string | undefined {
  const id = pickFirstPath(data, contract.taskIdPaths);
  return id === undefined ? undefined : String(id);
}
