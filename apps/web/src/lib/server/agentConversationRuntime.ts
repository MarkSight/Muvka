/**
 * 进程内的 agent 轮次注册表：记录每个会话正在跑的轮次，供断线重连回放、取消和「正在生成」指示使用。
 *
 * 数据通道：stream 路由 POST 开始一轮 → 本模块记事件 → GET 重连时回放缓冲并接着 tail；DELETE 走取消。
 * 不变量：
 *   1. key 为 `${projectId}:${sessionId}`，同一会话同时只有一个活动轮次；
 *   2. 缓冲区是尽力而为的实时反馈，历史事实以数据库 transcript 为准；
 *   3. 结束、取消都只影响自己那条轮次，不得误删后来者；
 *   4. 任何入口都经 `acquireAgentTurnLease` 准入，已有轮次时拿不到租约，绝不 abort 别人的轮次。
 * 进程本地状态：进程重启即清空，所以重连只对同一实例内的进行中轮次有效。
 */

import type { SessionEvent } from "@muvka/agent";

/** 一轮运行中的会话：`settled` 在运行时清理完成后 resolve，取消接口等它。 */
interface ActiveTurn {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  /** 轮次开始时间，epoch 毫秒。 */
  startedAt: number;
  /** 轮次 id：`${sessionId}:${startedAt}`。 */
  turnId: string;
  /** 本轮已产生的会话事件，随流增长；重连时按顺序回放。 */
  events: SessionEvent[];
  /** 运行时清理（注册表释放、落库收尾）完成的信号。 */
  settled: Promise<void>;
  /** 结算 settled 信号的回调。 */
  resolveSettled: () => void;
  /** 轮次阶段：`compressing` 期间客户端不允许新增排队（压缩会重建历史）；进程重启即丢，不持久化。 */
  phase: AgentTurnPhase;
}

export type AgentTurnPhase = "running" | "compressing";

/**
 * 一个会话的轮次租约：只有会话空闲时才拿得到，`release` 结束登记并结算 `settled`（幂等）。
 * `turnId` 是 `${sessionId}:${startedAt}`，转写与审计都用它作轮次身份。
 */
export interface AgentTurnLease {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  startedAt: number;
  turnId: string;
  release(): void;
}

/** 轮次 key：项目与会话都要带上，避免不同项目的同名会话互相干扰。 */
function turnKey(projectId: string, sessionId: string) {
  return `${projectId}:${sessionId}`;
}

/**
 * 创建一个轮次注册表。返回的方法都同步操作内存 Map，不落库。
 *
 */
export function createAgentTurnRegistry() {
  const activeTurns = new Map<string, ActiveTurn>();
  /** 每个会话上一轮的开始时间：同毫秒连开两轮（续跑紧接上一轮）时让 `turnId` 仍然唯一。 */
  const lastStartedAt = new Map<string, number>();

  return {
    /**
     * 租约式准入：会话空闲才返回租约，已有轮次返回 null，绝不 abort 别人的轮次——任何入口都只经这里开轮次。
     * `release` = `finish` + 结算 `settled`，重复调用无害；取消接口等的就是这个 `settled`。
     */
    acquire(projectId: string, sessionId: string): AgentTurnLease | null {
      const key = turnKey(projectId, sessionId);
      if (activeTurns.has(key)) return null;
      const controller = new AbortController();
      let resolveSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const startedAt = Math.max(Date.now(), (lastStartedAt.get(key) ?? 0) + 1);
      lastStartedAt.set(key, startedAt);
      const turnId = `${sessionId}:${startedAt}`;
      activeTurns.set(key, {
        projectId,
        sessionId,
        controller,
        startedAt,
        turnId,
        events: [],
        settled,
        resolveSettled,
        phase: "running",
      });
      return {
        projectId,
        sessionId,
        controller,
        startedAt,
        turnId,
        release: () => {
          this.finish(projectId, sessionId, controller);
          resolveSettled();
        },
      };
    },
    /**
     * 原子续交租约：在当前租约持有期间无缝切到下一轮，中间不留活动轮次为空的窗口，
     * 避免并发请求在两轮交接时抢到租约。若当前租约已被释放或已被取消/篡改则返回 null。
     */
    handover(lease: AgentTurnLease): AgentTurnLease | null {
      const key = turnKey(lease.projectId, lease.sessionId);
      const active = activeTurns.get(key);
      if (!active || active.controller !== lease.controller) return null;

      // 结算旧轮次的 settled 信号，解除等待者阻塞
      active.resolveSettled();

      const controller = new AbortController();
      let resolveSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const startedAt = Math.max(Date.now(), (lastStartedAt.get(key) ?? 0) + 1);
      lastStartedAt.set(key, startedAt);
      const turnId = `${lease.sessionId}:${startedAt}`;
      activeTurns.set(key, {
        projectId: lease.projectId,
        sessionId: lease.sessionId,
        controller,
        startedAt,
        turnId,
        events: [],
        settled,
        resolveSettled,
        phase: "running",
      });
      return {
        projectId: lease.projectId,
        sessionId: lease.sessionId,
        controller,
        startedAt,
        turnId,
        release: () => {
          this.finish(lease.projectId, lease.sessionId, controller);
          resolveSettled();
        },
      };
    },
    /**
     * 切换轮次阶段。只认登记在案的那条 controller：被取消后晚到的事件不会改后来者的阶段。
     * 没有活动轮次（如空闲维护触发的压缩）时是空操作。
     */
    setPhase(
      projectId: string,
      sessionId: string,
      controller: AbortController,
      phase: AgentTurnPhase,
    ): void {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      if (turn && turn.controller === controller) turn.phase = phase;
    },
    /** 追加一条事件到当前轮次缓冲；会话没有活动轮次时静默丢弃。 */
    record(projectId: string, sessionId: string, event: SessionEvent): void {
      activeTurns.get(turnKey(projectId, sessionId))?.events.push(event);
    },
    /**
     * 轮次收尾时释放登记。只在该轮次的 controller 仍登记在案时才删除——被顶掉的旧轮次晚一步收尾时，
     * 不能把已经顶替它的新轮次一起删掉。
     */
    finish(projectId: string, sessionId: string, controller: AbortController): void {
      const key = turnKey(projectId, sessionId);
      if (activeTurns.get(key)?.controller === controller) activeTurns.delete(key);
    },
    /** 请求取消：给了 sessionId 只取消该会话，否则取消该项目下所有在跑的轮次。不等清理完成。 */
    cancel(projectId: string, sessionId?: string | null): void {
      if (sessionId) {
        activeTurns
          .get(turnKey(projectId, sessionId))
          ?.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
        return;
      }
      for (const turn of activeTurns.values()) {
        if (turn.projectId === projectId) {
          turn.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
        }
      }
    },
    /**
     * 取消并等运行时清理完成（`settled`）。删除会话的接口先调它再删库，
     * 否则被取消的轮次收尾时还会往已删除的会话上写。没有活动轮次时立即返回。
     */
    async cancelAndWait(projectId: string, sessionId: string): Promise<void> {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      if (!turn) return;
      turn.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
      await turn.settled.catch(() => {});
    },
    /**
     * 某一时刻的副本（含事件数组浅拷贝），用来判断「有没有轮次在跑」，
     * 不暴露会被后续事件继续改写的活对象。没有活动轮次返回 null。
     */
    snapshot(projectId: string, sessionId: string): ActiveTurn | null {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      return turn ? { ...turn, events: [...turn.events] } : null;
    },
    /**
     * 返回活轮次本身（`events` 会随流继续增长）。重连接口用它先回放已有事件、再接着 tail；
     * 调用方不得修改返回对象。没有活动轮次返回 null。
     */
    attach(projectId: string, sessionId: string): ActiveTurn | null {
      return activeTurns.get(turnKey(projectId, sessionId)) ?? null;
    },
  };
}

/** 进程级单例；agent 路由、画布与删除会话的接口共用同一个注册表。 */
const runtimeGlobal = globalThis as typeof globalThis & {
  __muvkaAgentTurnRegistry?: ReturnType<typeof createAgentTurnRegistry>;
};
if (!runtimeGlobal.__muvkaAgentTurnRegistry) {
  runtimeGlobal.__muvkaAgentTurnRegistry = createAgentTurnRegistry();
}
export const agentTurnRegistry = runtimeGlobal.__muvkaAgentTurnRegistry;

/** 租约式准入的进程级入口：流式 POST、审批续跑、非流式 POST、续跑回合与编辑重发都经这里。 */
export function acquireAgentTurnLease(projectId: string, sessionId: string): AgentTurnLease | null {
  return agentTurnRegistry.acquire(projectId, sessionId);
}

/** 原子续交租约的进程级入口：回合收尾且队列非空时无缝切换到下一轮，避免释放再获取之间的并发抢锁空窗。 */
export function handoverAgentTurnLease(lease: AgentTurnLease): AgentTurnLease | null {
  return agentTurnRegistry.handover(lease);
}
