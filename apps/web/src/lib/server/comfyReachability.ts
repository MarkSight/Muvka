/**
 * ComfyUI 可达性预检与退避（D-212）：自动重提前先确认生成服务回来了，免得抖动期里
 * 任务一次次回 pending 把重提预算瞬间烧光（任务中心没有 not-before 字段，退避只能在 worker 里做）。
 *
 * 只发只读 GET，永不 POST、不提交任何生成。本函数不持有 `comfyui` 端点租约——租约只包住真正的
 * 提交与轮询（`runComfyJob`），预检期间的等待不会占住单并发池。
 */
import { fetchWithOutboundPolicy } from "./outboundPolicy";

/** 退避序列：首次探测失败后依次等 15 s / 30 s / 60 s 再探，总等待 105 s，在设计的 3 分钟上限之内。 */
export const COMFY_REACHABILITY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000];
/** 单次探测的超时。 */
const PROBE_TIMEOUT_MS = 5_000;

export interface ComfyReachabilityDeps {
  fetchImpl?: typeof fetch;
  /** 可注入的等待；缺省按真实时钟，取消时提前结束。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 覆盖退避序列（测试用）。 */
  delaysMs?: readonly number[];
  signal?: AbortSignal;
}

export interface ComfyReachabilityResult {
  reachable: boolean;
  /** 探测次数。 */
  attempts: number;
  /** 累计等待毫秒数。 */
  waitedMs: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** 探一次：`/system_stats` 2xx 即可达；该端点不存在（404）时退到 `/queue`。网络错误与 5xx 都是不可达。 */
async function probeOnce(base: string, deps: ComfyReachabilityDeps): Promise<boolean> {
  for (const path of ["/system_stats", "/queue"]) {
    try {
      const res = await fetchWithOutboundPolicy(`${base}${path}`, {
        purpose: "provider",
        signal: deps.signal,
        timeoutMs: PROBE_TIMEOUT_MS,
        fetchImpl: deps.fetchImpl,
      });
      if (res.ok) return true;
      if (res.status !== 404) return false;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 等生成服务可达：先探一次，不可达就按退避序列等待再探；序列用完仍不可达返回 `reachable: false`
 * （调用方把它当作本次尝试失败，消耗一次重提预算）。任务被取消时抛 `cancelled`。
 */
export async function waitForComfyReachable(
  baseUrl: string,
  deps: ComfyReachabilityDeps = {},
): Promise<ComfyReachabilityResult> {
  const base = baseUrl.replace(/\/$/, "");
  const delays = deps.delaysMs ?? COMFY_REACHABILITY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;
  let attempts = 0;
  let waitedMs = 0;
  for (let step = 0; step <= delays.length; step++) {
    if (deps.signal?.aborted) throw new Error("cancelled");
    attempts += 1;
    if (await probeOnce(base, deps)) return { reachable: true, attempts, waitedMs };
    if (step === delays.length) break;
    const delay = delays[step] as number;
    await sleep(delay, deps.signal);
    waitedMs += delay;
    if (deps.signal?.aborted) throw new Error("cancelled");
  }
  return { reachable: false, attempts, waitedMs };
}
