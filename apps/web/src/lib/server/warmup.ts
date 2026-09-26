/**
 * 启动预热的步骤控制器：同一进程内每个具名步骤最多成功执行一次，正在执行的步骤共享同一个 Promise。
 *
 * 数据通道：`serverContext` 启动 → `backgroundWarmup` → 本控制器 → 各迁移/修复步骤。
 * 不变量：
 *   1. 已完成（`completed`）的步骤再调 `runOnce` 立即返回，不重复执行；
 *   2. 并发调用同一步骤只会真正执行一次，其余调用 await 同一个 Promise；
 *   3. 失败会记录 `failed` 与错误信息并向外抛，之后再次调用会重试——预热失败不能伪装成成功。
 * 边界：只记状态与耗时，不知道步骤具体做什么；状态是进程内存，重启即重置。
 * `snapshot()` 供健康检查与调试读取，`promise` 字段不外泄。
 */

/** 步骤状态：`running` 表示已有一次执行在飞，`failed` 的步骤下次调用会重试。 */
export type WarmupStepStatus = "running" | "completed" | "failed";

/** 单个步骤的外部快照；`durationMs` 单位毫秒，只在执行结束后有值。 */
export interface WarmupStepSnapshot {
  name: string;
  status: WarmupStepStatus;
  durationMs?: number;
  error?: string;
}

/** 内部状态 = 快照 + 在飞 Promise（用于让并发调用共享同一次执行）。 */
interface WarmupStepState extends WarmupStepSnapshot {
  promise?: Promise<void>;
}

/** 控制器选项。 */
interface WarmupControllerOptions {
  /** 可注入时钟，单位毫秒；测试用它得到确定耗时。 */
  now?: () => number;
}

/** 控制器接口：跑步骤与读快照。 */
export interface WarmupController {
  runOnce(name: string, step: () => void | Promise<void>): Promise<void>;
  snapshot(): { steps: WarmupStepSnapshot[] };
}

/**
 * 创建控制器。步骤用名字去重，因此不同调用点的同名步骤会互相顶替——名字要写成唯一且描述性的。
 */
export function createWarmupController(options: WarmupControllerOptions = {}): WarmupController {
  const now = options.now ?? (() => performance.now());
  const steps = new Map<string, WarmupStepState>();

  return {
    /**
     * 跑一次具名步骤：已完成直接返回，在飞则复用同一个 Promise，失败过的会再试一次。
     * 返回的 Promise 在失败时 reject（调用方要自己决定是否吞掉）。
     */
    async runOnce(name, step) {
      const existing = steps.get(name);
      if (existing?.status === "completed") return;
      if (existing?.status === "running" && existing.promise) return existing.promise;

      const startedAt = now();
      const state: WarmupStepState = { name, status: "running" };
      const promise = Promise.resolve()
        .then(step)
        .then(() => {
          steps.set(name, {
            name,
            status: "completed",
            durationMs: now() - startedAt,
          });
        })
        .catch((err) => {
          steps.set(name, {
            name,
            status: "failed",
            durationMs: now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        });
      state.promise = promise;
      steps.set(name, state);
      return promise;
    },
    /** 步骤快照：`promise` 是内部调度用的，不外泄。 */
    snapshot() {
      return {
        steps: [...steps.values()].map(({ promise: _promise, ...step }) => step),
      };
    },
  };
}

/** 进程级单例；`backgroundWarmup` 与健康检查共用它，保证同一步骤不会跨调用点重复执行。 */
export const serverWarmup = createWarmupController();
