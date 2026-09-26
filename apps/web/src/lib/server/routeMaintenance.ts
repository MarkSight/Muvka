/**
 * 路由侧的维护调度器：按 key 去重，把维护步骤推迟到本次响应之后执行，避免并发重复跑。
 *
 * 数据通道：调用路由 → `scheduleMaintenance` → `setTimeout` → 维护步骤（由 `measured` 记录耗时）。
 * 边界：只负责去重与延迟，不排队、不重试、不返回结果；步骤抛错被吞掉，只打一条 warn。
 * 去重规则：同一 key 正在跑就不排；上次跑完距现在不足 `ttlMs` 也不排。
 * 状态：进程内 Map，重启即清空；`clearScheduledMaintenance` 只给测试收尾用。
 */

import { measured } from "./perf";

interface ScheduledMaintenance {
  /** 上次开始执行的时间（ms）；步骤抛错时归零，表示下次可以立即重排。 */
  lastRunAt: number;
  running: boolean;
}

/** 进程级调度记录，key 由调用方约定；重启即清空。 */
const projectMaintenance = new Map<string, ScheduledMaintenance>();

/**
 * 按 key 去重后延迟调度一次维护步骤：已在跑、或上次跑完未满 `ttlMs` 时静默返回。
 *
 * `ttlMs` 默认 60s、`delayMs` 默认 50ms，单位都是毫秒。步骤同步执行；抛错时记一条
 * `[warmup] <key> failed` 并把 `lastRunAt` 归零，所以失败不会等 TTL 才允许重排。
 * 函数返回只表示「已排入定时器」，不代表步骤执行成功。
 */
export function scheduleMaintenance(
  key: string,
  step: () => void,
  options: { ttlMs?: number; delayMs?: number } = {},
): void {
  const ttlMs = options.ttlMs ?? 60_000;
  const delayMs = options.delayMs ?? 50;
  const now = Date.now();
  const existing = projectMaintenance.get(key);
  if (existing?.running) return;
  if (existing && now - existing.lastRunAt < ttlMs) return;

  projectMaintenance.set(key, { lastRunAt: now, running: true });
  setTimeout(() => {
    try {
      measured(key, step);
      projectMaintenance.set(key, { lastRunAt: Date.now(), running: false });
    } catch (err) {
      projectMaintenance.set(key, { lastRunAt: 0, running: false });
      console.warn(`[warmup] ${key} failed`, err);
    }
  }, delayMs);
}

/** 清空调度记录；不影响已经排进定时器的步骤。 */
export function clearScheduledMaintenance(): void {
  projectMaintenance.clear();
}
