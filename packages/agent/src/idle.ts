/**
 * 会话空闲维护的计时器：宿主在每次用户交互后调 `touch()`，静默超过阈值就替用户先做一次压缩与缓存预热。
 *
 * 边界：本模块只负责计时与去重，压缩和预热的实际逻辑在 `AgentSession.idleMaintain`。
 * 维护失败一律吞掉——它是提前量，不是用户请求的一部分，失败不能让用户看到错误。
 */

import type { AgentSession } from "./session.js";

/**
 * 空闲维护计时器。与 session 一对一，由宿主在会话存续期间持有。
 */
export class IdleManager {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  /**
   * 创建一个不自动启动的空闲管理器：要由宿主在每次用户交互后调 `touch()` 才开始计时。
   *
   * @param session 被维护的会话，只调用它的 `idleMaintain`
   */
  constructor(
    private readonly session: AgentSession,
    /**
     * 判空闲的阈值，单位 ms。默认值与 `AgentSettingsSchema.idleAfterMs` 一致；
     * 线上由 `agentSettings.idleAfterMs` 传入（`apps/web/src/lib/server/agent.ts`）。
     */
    private readonly idleAfterMs: number = 90_000,
  ) {}

  /** 每次用户交互都要调用，重置空闲计时。重复调用不会叠加多个计时器。 */
  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), this.idleAfterMs);
  }

  /** 停掉计时器；已在执行的维护任务不打断，由 session 侧的 `stopMaintenance` 负责中止。 */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * 跑一次空闲维护；并发调用直接返回，不排队（维护本身可能慢过一个空闲窗口）。
   * `session.idleMaintain` 的异常在这里被吞掉：空闲维护失败不该冒到用户面前。
   */
  private async run(): Promise<void> {
    // `running` 挡住重入：维护任务本身可能慢到超过一个空闲窗口，再触发一次会并发压历史。
    if (this.running) return;
    this.running = true;
    try {
      await this.session.idleMaintain();
    } catch {
      // 空闲维护是尽力而为，失败不能冒到用户面前（下一次用户消息仍走正常路径）。
    } finally {
      this.running = false;
    }
  }
}
