/**
 * 单条生成请求的浏览器流客户端：订阅 `/api/generations/[requestId]/stream`，把收到的事件折成一次
 * `["creationTimeline"]` 失效。
 *
 * 数据通道：`generation_events` 表（事实来源）→ 服务端 SSE 轮询投影 → 本客户端 → react-query 重取时间线。
 * 事件顺序（D-023）：开始事件（`accepted`，尝试推进依次为 `dispatching`/`queued`/`running`）→ 增量
 * （`candidate`/`partial`）→ 终态（`completed` | `failed` | `cancelled` 之一）；终态到达即自行关流。
 * 本客户端不缓存正文，只负责「有变化就重取」，数据库始终是事实来源。
 * 重连：断线后带 `lastEventId` 游标续传（`?lastEventId=`），最多重试 `MAX_RECONNECT_ATTEMPTS` 次，
 * 间隔从 1s 起指数退避、封顶 30s；同一 `${requestId}:${eventId}` 只处理一次，重放不会重复触发失效。
 * 隔离：连接按 `requestId` 分开管理，聚合状态由订阅集合算出——全部连上 `connected`，还有没连上的
 * `connecting`，没有订阅 `disconnected`。
 * 生命周期：应用级单例由 `getGenerationStreamClient` 提供，退出登录或测试收尾用
 * `resetGenerationStreamClient` 销毁。
 */
import type { QueryClient } from "@tanstack/react-query";

/** 聚合连接状态；`connecting` 覆盖首次连接与退避重连中两种情况。 */
export type StreamState = "connecting" | "connected" | "disconnected" | "error";

/** 该路由会推送的业务事件名，与 `app/api/generations/[requestId]/stream/route.ts` 的产出对应。 */
const EVENT_TYPES = [
  "created",
  "accepted",
  "dispatching",
  "queued",
  "running",
  "candidate",
  "late_result",
  "partial",
  "completed",
  "failed",
  "cancelled",
] as const;
/** 终态事件；收到即退订关流，不再重连。 */
const TERMINAL_TYPES = new Set<string>(["completed", "failed", "cancelled"]);
/** 单条请求的最大重试次数；用尽后状态置 `error`，等用户手动刷新或重新提交。 */
const MAX_RECONNECT_ATTEMPTS = 5;
/** 退避基数，单位 ms；第 n 次重试等 `1s × 2^n`。 */
const BASE_RECONNECT_DELAY_MS = 1_000;
/** 退避上限，单位 ms。 */
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * 管理一批请求流的连接、重连与聚合状态；一个实例服务整个应用（见 {@link getGenerationStreamClient}）。
 *
 * 事件带 `id` 时把游标记在 `lastEventIds` 供重连续传；不带 `id` 的事件去重键为空，一律处理。
 * 收到终态事件会把该请求从订阅集合里移除——终态不会再更新，留着只会一直重连。
 */
export class GenerationStreamClient {
  /** requestId → 当前打开的 EventSource。 */
  private readonly sources = new Map<string, EventSource>();
  /** 仍被订阅、应保持连接的请求。 */
  private readonly activeRequestIds = new Set<string>();
  /** 已经 open 过的请求，用来聚合出 `connected`。 */
  private readonly connectedRequestIds = new Set<string>();
  /** 每条请求最后确认的事件 id，重连时当游标；退订不清，重新订阅可续传。 */
  private readonly lastEventIds = new Map<string, string>();
  /** 已处理过的事件键 `${requestId}:${eventId}`，挡住重连重放；退订/终态时按请求前缀清理，不无限增长。 */
  private readonly processedEventIds = new Set<string>();
  /** 每条请求已重试的次数；连接成功时清零。 */
  private readonly reconnectAttempts = new Map<string, number>();
  /** 每条请求待触发的重连计时器，退订与销毁时取消。 */
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stateListeners = new Set<(state: StreamState) => void>();
  /** 身份过期（`identity_expired` 事件）的监听者；退出登录流程挂在这里。 */
  private readonly identityExpiredListeners = new Set<() => void>();
  /** 当前聚合状态；只在 `setState` 里改，保证变了才通知。 */
  private _state: StreamState = "disconnected";

  constructor(private readonly queryClient: QueryClient) {}

  get state(): StreamState {
    return this._state;
  }

  /** 订阅聚合状态变化，返回退订函数；状态不变时不会触发。 */
  onStateChange(listener: (state: StreamState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** 订阅身份过期事件，返回退订函数；触发后不自动恢复，需要调用方走重新登录。 */
  onIdentityExpired(listener: () => void): () => void {
    this.identityExpiredListeners.add(listener);
    return () => this.identityExpiredListeners.delete(listener);
  }

  /** 订阅一条请求的事件流；空 ID 或已订阅时直接返回（幂等，不会开出第二条连接）。 */
  subscribe(requestId: string): void {
    if (!requestId || this.activeRequestIds.has(requestId)) return;
    this.activeRequestIds.add(requestId);
    this.connect(requestId);
  }

  /**
   * 退订：关连接、取消待重连、清掉退避计数，再重算聚合状态；本地游标保留，重新订阅可从断点续传。
   * 去重记录按请求前缀清掉——退订后不再收这条请求的事件，活跃流的去重语义不受影响。
   */
  unsubscribe(requestId: string): void {
    this.activeRequestIds.delete(requestId);
    this.closeSource(requestId);
    this.clearReconnectTimer(requestId);
    this.reconnectAttempts.delete(requestId);
    this.clearProcessedEventIds(requestId);
    this.refreshAggregateState();
  }

  /**
   * 建一条 EventSource 并挂上各事件处理函数。
   *
   * 已有连接或请求已退订时不建。带游标时用 `?lastEventId=` 续传，服务端从确认序号之后接着推。
   */
  private connect(requestId: string): void {
    if (!this.activeRequestIds.has(requestId) || this.sources.has(requestId)) return;
    const cursor = this.lastEventIds.get(requestId);
    const query = cursor ? `?lastEventId=${encodeURIComponent(cursor)}` : "";
    const source = new EventSource(
      `/api/generations/${encodeURIComponent(requestId)}/stream${query}`,
    );
    this.sources.set(requestId, source);
    this.refreshAggregateState();

    source.onopen = () => {
      this.reconnectAttempts.set(requestId, 0);
      this.connectedRequestIds.add(requestId);
      this.refreshAggregateState();
    };

    for (const type of EVENT_TYPES) {
      source.addEventListener(type, (event) => {
        this.handleEvent(requestId, type, event as MessageEvent);
      });
    }
    // 兜底：有些代理会剥掉 `event` 字段，只剩默认的 message 事件，这种情况按 `running` 处理。
    source.onmessage = (event) => this.handleEvent(requestId, "running", event);
    source.addEventListener("identity_expired", () => {
      this.activeRequestIds.delete(requestId);
      this.closeSource(requestId);
      for (const listener of this.identityExpiredListeners) listener();
      this.setState("error");
    });
    source.onerror = () => {
      this.closeSource(requestId);
      this.scheduleReconnect(requestId);
    };
  }

  /**
   * 处理一条业务事件：按 `${requestId}:${eventId}` 去重、记下游标，然后只做一件事——让时间线查询失效。
   *
   * 失效目标是 `["creationTimeline"]` 这一份缓存。
   * `refetchType` 取 `"active"`：只重取挂载中的查询，不唤醒没挂载的。
   * 正文不落在这里，时间线仍以数据库为准。终态（completed/failed/cancelled）到达时自行退订并关流。
   */
  private handleEvent(requestId: string, type: string, event: MessageEvent): void {
    const eventId = event.lastEventId;
    const dedupeKey = eventId ? `${requestId}:${eventId}` : "";
    if (dedupeKey && this.processedEventIds.has(dedupeKey)) return;
    if (dedupeKey) this.processedEventIds.add(dedupeKey);
    if (eventId) this.lastEventIds.set(requestId, eventId);

    this.queryClient.invalidateQueries({
      queryKey: ["creationTimeline"],
      refetchType: "active",
    });
    if (TERMINAL_TYPES.has(type)) {
      this.activeRequestIds.delete(requestId);
      this.closeSource(requestId);
      this.clearReconnectTimer(requestId);
      // 终态即退订：这条请求不会再有事件，去重记录一并清掉，集合不随历史请求无限增长。
      this.clearProcessedEventIds(requestId);
      this.refreshAggregateState();
    }
  }

  /**
   * 清掉某条请求的全部去重记录（键前缀 `${requestId}:`）。
   *
   * 只在退订与终态分支调用：请求不再活跃后记录没有意义，留着只会无限增长；仍在活跃流里的记录
   * 不受影响，同一事件在活跃流内依旧只处理一次。重新订阅靠 `lastEventIds` 游标续传，不依赖这些记录。
   */
  private clearProcessedEventIds(requestId: string): void {
    const prefix = `${requestId}:`;
    for (const key of this.processedEventIds) {
      if (key.startsWith(prefix)) this.processedEventIds.delete(key);
    }
  }

  /**
   * 排一次重连：间隔 = 1s × 2^已试次数，封顶 30s；超过 `MAX_RECONNECT_ATTEMPTS` 次就置 `error` 不再重试。
   *
   * 已退订的请求直接返回（顺带重算聚合状态）。重排前先清旧计时器，同一条请求不会堆出多个重连。
   */
  private scheduleReconnect(requestId: string): void {
    if (!this.activeRequestIds.has(requestId)) {
      this.refreshAggregateState();
      return;
    }
    const attempts = this.reconnectAttempts.get(requestId) ?? 0;
    if (attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.setState("error");
      return;
    }
    const nextAttempt = attempts + 1;
    this.reconnectAttempts.set(requestId, nextAttempt);
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** nextAttempt, MAX_RECONNECT_DELAY_MS);
    this.clearReconnectTimer(requestId);
    this.reconnectTimers.set(
      requestId,
      setTimeout(() => {
        this.reconnectTimers.delete(requestId);
        this.connect(requestId);
      }, delay),
    );
    this.setState("disconnected");
  }

  /** 关掉并移除某请求的 EventSource，同时把它从「已连接」集合去掉；没建过连接时是空操作。 */
  private closeSource(requestId: string): void {
    this.sources.get(requestId)?.close();
    this.sources.delete(requestId);
    this.connectedRequestIds.delete(requestId);
  }

  /** 取消并移除某请求待触发的一次重连计时器。 */
  private clearReconnectTimer(requestId: string): void {
    const timer = this.reconnectTimers.get(requestId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(requestId);
  }

  /**
   * 由当前订阅集合重算聚合状态：没有订阅即 `disconnected`，全部 open 过才是 `connected`，
   * 其余（首连中或待重连）为 `connecting`。
   */
  private refreshAggregateState(): void {
    if (this.activeRequestIds.size === 0) {
      this.setState("disconnected");
      return;
    }
    const allConnected = [...this.activeRequestIds].every((id) => this.connectedRequestIds.has(id));
    this.setState(allConnected ? "connected" : "connecting");
  }

  /** 状态变了才通知订阅者；同值重复设置不触发回调。 */
  private setState(state: StreamState): void {
    if (state === this._state) return;
    this._state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  /**
   * 销毁实例：关掉全部连接与重连计时器，清空所有集合与监听者，状态回 `disconnected`。
   *
   * 退出登录（身份已失效，不该再收旧账号的事件）与测试收尾用；销毁后的实例不再可用。
   */
  destroy(): void {
    for (const requestId of this.sources.keys()) this.closeSource(requestId);
    for (const requestId of this.reconnectTimers.keys()) this.clearReconnectTimer(requestId);
    this.activeRequestIds.clear();
    this.connectedRequestIds.clear();
    this.lastEventIds.clear();
    this.processedEventIds.clear();
    this.reconnectAttempts.clear();
    this.stateListeners.clear();
    this.identityExpiredListeners.clear();
    this._state = "disconnected";
  }
}

/** 应用级单例；由 `resetGenerationStreamClient` 置空。 */
let globalStreamClient: GenerationStreamClient | null = null;

/** 取应用级单例；首次调用时用传入的 `queryClient` 建实例，之后的参数被忽略。 */
export function getGenerationStreamClient(queryClient: QueryClient): GenerationStreamClient {
  if (!globalStreamClient) globalStreamClient = new GenerationStreamClient(queryClient);
  return globalStreamClient;
}

/** 销毁并清掉单例，下次 `getGenerationStreamClient` 会新建一个（退出登录与测试收尾用）。 */
export function resetGenerationStreamClient(): void {
  globalStreamClient?.destroy();
  globalStreamClient = null;
}
