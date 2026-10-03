/**
 * 进程内的 agent 轮次注册表：记录每个会话正在跑的轮次，供断线重连回放、取消和「正在生成」指示使用。
 *
 * 数据通道：stream 路由 POST 开始一轮 → 本模块记事件 → GET 重连时回放缓冲并接着 tail；DELETE 走取消。
 * 不变量：
 *   1. key 为 `${projectId}:${sessionId}`，同一会话同时只有一个活动轮次；
 *   2. 缓冲区是尽力而为的实时反馈，历史事实以数据库 transcript 为准；
 *   3. 结束、取消都只影响自己那条轮次，不得误删后来者。
 * 进程本地状态：进程重启即清空，所以重连只对同一实例内的进行中轮次有效。
 */

import type { SessionEvent } from "@markartland/agent";

/** 一轮运行中的会话：`settled` 在运行时清理完成后 resolve，取消接口等它。 */
interface ActiveTurn {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  /** 轮次开始时间，epoch 毫秒。 */
  startedAt: number;
  /** 本轮已产生的会话事件，随流增长；重连时按顺序回放。 */
  events: SessionEvent[];
  /** 运行时清理（注册表释放、落库收尾）完成的信号。 */
  settled: Promise<void>;
}

interface BeginOptions {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  settled?: Promise<void>;
}

/** 轮次 key：项目与会话都要带上，避免不同项目的同名会话互相干扰。 */
function turnKey(projectId: string, sessionId: string) {
  return `${projectId}:${sessionId}`;
}

/**
 * 创建一个轮次注册表。返回的方法都同步操作内存 Map，不落库。
 *
 * `settled` 缺省为已 resolve 的 Promise，调用方没传时 `cancelAndWait` 不会等待任何清理。
 */
export function createAgentTurnRegistry() {
  const activeTurns = new Map<string, ActiveTurn>();

  return {
    /** 开始一轮并顶掉同会话的旧轮次：旧轮次会被 abort（原因 `Agent turn superseded`），新轮次进表。 */
    begin(options: BeginOptions): ActiveTurn & { previous?: ActiveTurn } {
      const key = turnKey(options.projectId, options.sessionId);
      const previous = activeTurns.get(key);
      previous?.controller.abort(new DOMException("Agent turn superseded", "AbortError"));
      const turn: ActiveTurn = {
        projectId: options.projectId,
        sessionId: options.sessionId,
        controller: options.controller,
        settled: options.settled ?? Promise.resolve(),
        startedAt: Date.now(),
        events: [],
      };
      activeTurns.set(key, turn);
      return { ...turn, previous };
    },
    /** 只在会话空闲时开新一轮；已有轮次在跑则返回 null，绝不 abort 正在跑的那一轮。 */
    beginIfIdle(options: BeginOptions): ActiveTurn | null {
      const key = turnKey(options.projectId, options.sessionId);
      if (activeTurns.has(key)) return null;
      const turn: ActiveTurn = {
        projectId: options.projectId,
        sessionId: options.sessionId,
        controller: options.controller,
        startedAt: Date.now(),
        events: [],
        settled: options.settled ?? Promise.resolve(),
      };
      activeTurns.set(key, turn);
      return turn;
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
  __markartlandAgentTurnRegistry?: ReturnType<typeof createAgentTurnRegistry>;
};
if (!runtimeGlobal.__markartlandAgentTurnRegistry) {
  runtimeGlobal.__markartlandAgentTurnRegistry = createAgentTurnRegistry();
}
export const agentTurnRegistry = runtimeGlobal.__markartlandAgentTurnRegistry;
