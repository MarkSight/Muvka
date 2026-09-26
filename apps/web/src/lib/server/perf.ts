/**
 * 启动与预热阶段的耗时采样：包住一段同步或异步逻辑，把 `名称=毫秒数` 交给回调或按开关打到控制台。
 *
 * 边界：只观测不干预——`measured*` 原样返回/抛出被包裹函数的结果与异常，`onMeasure` 抛错会覆盖原异常，
 * 所以回调也必须自己吞错。默认只在 `MARKARTLAND_PERF_LOG=1` 时打印。
 */

/** 一条采样记录；`durationMs` 单位毫秒，可能带小数（`performance.now()` 的精度）。 */
export interface MeasureRecord {
  name: string;
  durationMs: number;
}

/** 可注入的时钟，单位毫秒；测试用它得到确定值。 */
type Now = () => number;

/** 采样选项：换时钟、拿记录。 */
interface MeasureOptions {
  now?: Now;
  onMeasure?: (record: MeasureRecord) => void;
}

/** 默认时钟用 `performance.now()`（单调，不受系统时间调整影响）。 */
const defaultNow = () => performance.now();

/** 是否输出到控制台：由 `MARKARTLAND_PERF_LOG` 环境变量控制，缺省静默。 */
function shouldLogPerf(): boolean {
  return process.env.MARKARTLAND_PERF_LOG === "1";
}

/** 把若干记录拼成一行 `name=12ms name2=340ms`；毫秒数四舍五入到整数。 */
export function summarizeMeasures(records: MeasureRecord[]): string {
  return records.map((record) => `${record.name}=${Math.round(record.durationMs)}ms`).join(" ");
}

/** 同步采样：在 finally 里记时，`fn` 抛错也照样上报耗时并原样抛出。 */
export function measured<T>(name: string, fn: () => T, options: MeasureOptions = {}): T {
  const now = options.now ?? defaultNow;
  const start = now();
  try {
    return fn();
  } finally {
    const record = { name, durationMs: now() - start };
    options.onMeasure?.(record);
    if (shouldLogPerf()) console.info(`[perf] ${summarizeMeasures([record])}`);
  }
}

/** 异步采样：语义与 {@link measured} 相同，等 `fn` 的 Promise 落定后再记时（含等待时间）。 */
export async function measuredAsync<T>(
  name: string,
  fn: () => Promise<T>,
  options: MeasureOptions = {},
): Promise<T> {
  const now = options.now ?? defaultNow;
  const start = now();
  try {
    return await fn();
  } finally {
    const record = { name, durationMs: now() - start };
    options.onMeasure?.(record);
    if (shouldLogPerf()) console.info(`[perf] ${summarizeMeasures([record])}`);
  }
}
