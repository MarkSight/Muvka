/**
 * 「只在有生成在跑时才轮询」的判断：扫一遍查询数据里已知的状态字段，没有活动状态就让 react-query 停掉定时器。
 *
 * 消费方是各列表页与画布的 `refetchInterval`（见 {@link activeOnlyQueryRefetchInterval}）；本模块不发请求。
 * 边界：只认 `STATE_KEYS` 里那 7 个状态字段名，新加状态列要同步登记，否则那一处会一直判成「没有活动」
 * 而不再刷新。扫描不限深度，因为各接口把状态放在不同层（顶层数组、`{storyboards: [...]}`、嵌套对象）。
 */

/** 进行中的状态值；`generating` 是长文本流用的写法，其余是任务/生成行的状态值。 */
const ACTIVE_STATES = new Set(["pending", "queued", "running", "generating"]);
/** 会被扫描的状态字段名；分领域命名不同（分镜 `generationState`、轨 `state`…），漏登记即漏轮询。 */
const STATE_KEYS = new Set([
  "state",
  "writeState",
  "eventState",
  "generationState",
  "extractState",
  "audioState",
  "voiceBindState",
]);

/**
 * 深度扫描任意值，判断里面是否还有生成在进行。
 *
 * 数组逐项递归，对象则先看已知状态字段、再递归其余嵌套值；非对象输入一律 false。
 */
export function hasActiveGenerationState(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasActiveGenerationState);

  for (const [key, nested] of Object.entries(value)) {
    if (STATE_KEYS.has(key) && typeof nested === "string" && ACTIVE_STATES.has(nested)) return true;
    if (nested && typeof nested === "object" && hasActiveGenerationState(nested)) return true;
  }
  return false;
}

/**
 * 有活动状态就返回 `intervalMs`（单位毫秒），否则返回 false。
 *
 * `select` 先取出真正要判断的子树，避免整份响应里别处的状态误导判断。
 */
export function activeOnlyRefetchInterval<T>(
  data: T,
  options: { intervalMs: number; select?: (data: T) => unknown },
): number | false {
  return hasActiveGenerationState(options.select ? options.select(data) : data)
    ? options.intervalMs
    : false;
}

/**
 * 包成 `useQuery` 的 `refetchInterval` 直接可用的形式。
 *
 * 返回的函数每次拿到当时的查询数据判断；数据还没到时按「没有活动」处理，不发请求。
 */
export function activeOnlyQueryRefetchInterval<T = unknown>(
  intervalMs: number,
  select?: (data: T | undefined) => unknown,
) {
  return (query: { state: { data?: T } }) =>
    activeOnlyRefetchInterval(query.state.data as T | undefined, { intervalMs, select });
}
