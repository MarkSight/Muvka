/**
 * 长文本生成的客户端流层：项目级 SSE、外部快照 store 与按 key 的界面订阅。
 * 高频模型增量在此合并渲染通知，避免长文档逐 token 重绘。
 */
"use client";

import type { GenerationLive, GenerationLiveEvent } from "@/lib/generationStreamLive";
/**
 * 长文本统一流层的客户端一半：一个项目一条 EventSource，喂给一个外部 store，界面按 key 订阅自己要的那条。
 *
 * 数据通道：任务 worker / agent 文档桥 → `lib/server/generationStream.ts` 的进程内注册表 → 项目级 SSE 路由
 * → 本模块 → 各界面。
 * 连接由 {@link GenerationStreamProvider} 建立，它挂在项目布局上，项目内导航不重建；连上后先收一条
 * `snapshot`（当前全部活动流），随后是 `generation` 增量事件与 25 秒一次的 `ping` 心跳。
 * 事件顺序（D-023）：`started → delta/item → done | error`；`started` 在生成开始时发出、不等首个 token，
 * 界面据此立刻显示「生成中」。数据库是事实来源，这里的缓冲只是尽力而为的实时反馈，终态流短暂保留即清。
 * key 与服务端一致，形如 `${kind}:${id}`（见 `generationStreamKey`）；订阅按 key 隔离，别的流变化不会让
 * 本组件重渲染。
 * 重连：EventSource 自己重连，服务端重连后重发一份完整 `snapshot`，store 按快照对齐。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { keepStreamWhileVisible } from "./projectStreamVisibility";

/** 单条流的状态；`generating` 是唯一可继续写入的状态，`done` 与 `error` 都是终态。 */
export type GenerationStreamStatus = "generating" | "done" | "error";

/** 一条流对外可见的内容。 */
export interface GenerationStreamSlice {
  live?: GenerationLive;
  /** 累积的文本增量。 */
  text: string;
  /** 已校验的结构化条目，按 `item` 事件追加。 */
  items: unknown[];
  status: GenerationStreamStatus;
  /** 失败原因文本；仅 `error` 状态有值。 */
  error?: string;
}

/** 服务端 `snapshot` 里的一条流；比 slice 多一个归属 key。 */
type ServerSnapshot = {
  live?: GenerationLive;
  key: string;
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
};

/** 服务端 `generation` 事件的形状；顺序约定见文件头。 */
export type ServerEvent =
  | GenerationLiveEvent
  /** 生成开始；收到即建一条空正文的 `generating` 流。 */
  | { type: "started"; key: string }
  /** 文本增量，追加到 `text`。 */
  | { type: "delta"; key: string; delta: string }
  /** 一条已校验的结构化条目，追加到 `items`。 */
  | { type: "item"; key: string; item: unknown }
  /** 正常结束。 */
  | { type: "done"; key: string }
  /** 失败结束；`error` 是失败原因文本。 */
  | { type: "error"; key: string; error: string };

/** 带 key 的流内容；按前缀订阅的界面靠它知道这条流属于哪个对象。 */
export interface KeyedGenerationStreamSlice extends GenerationStreamSlice {
  key: string;
}

/** 前缀无命中时返回的共享空数组；引用恒定，`useSyncExternalStore` 不会因为它反复重渲染。 */
const EMPTY_MATCHES: KeyedGenerationStreamSlice[] = [];

/** 高频模型增量合并到约 10fps；数据仍逐条保存，避免长骨架逐 token 重渲染卡死页面。 */
const GENERATION_STREAM_NOTIFY_INTERVAL_MS = 100;

/**
 * 进程内的流快照表：key → 内容，外加按 key 与按前缀两种订阅方式。
 *
 * 快照由 Provider 收到 `snapshot` 时整份对齐，增量由 `generation` 事件逐条应用。
 * `version` 每次变更自增，前缀查询按版本记忆化，同一版本内返回的数组引用稳定。
 */
export class GenerationStreamStore {
  private slices = new Map<string, GenerationStreamSlice>();
  /** key → 只关心这一条流的订阅者。 */
  private listeners = new Map<string, Set<() => void>>();
  /** 关心任意流变化的订阅者（前缀订阅走这里）。 */
  private globalListeners = new Set<() => void>();
  /** 每次变更自增，用于前缀查询的记忆化失效。 */
  private version = 0;
  private prefixCache = new Map<string, { version: number; value: KeyedGenerationStreamSlice[] }>();
  private pendingNotifies = new Set<string>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  /** 取某条流的当前内容；没有这条流就返回 null（不是「空流」）。 */
  get(key: string): GenerationStreamSlice | null {
    return this.slices.get(key) ?? null;
  }

  /** 取 key 以 `prefix` 开头的活动/近期流；同一版本内命中缓存则直接返回上次的数组。 */
  getMatching(prefix: string): KeyedGenerationStreamSlice[] {
    const cached = this.prefixCache.get(prefix);
    if (cached && cached.version === this.version) return cached.value;
    const value: KeyedGenerationStreamSlice[] = [];
    for (const [key, slice] of this.slices) {
      if (key.startsWith(prefix)) value.push({ key, ...slice });
    }
    const result = value.length === 0 ? EMPTY_MATCHES : value;
    this.prefixCache.set(prefix, { version: this.version, value: result });
    return result;
  }

  /** 订阅单个 key 的变化，返回退订函数。 */
  subscribe(key: string, cb: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  /** 订阅任意 key 的变化，返回退订函数。 */
  subscribeAll(cb: () => void): () => void {
    this.globalListeners.add(cb);
    return () => {
      this.globalListeners.delete(cb);
    };
  }

  /** 自增版本，先通知该 key 的订阅者，再通知全局订阅者。 */
  private emit(key: string): void {
    this.version += 1;
    for (const cb of this.listeners.get(key) ?? []) cb();
    for (const cb of this.globalListeners) cb();
  }

  /**
   * 用服务端快照整份对齐：快照里没有的 key 先删掉并通知，再逐个覆盖快照里的流。
   *
   * 内容按快照覆盖而不是合并——快照是权威，重连后正文与条目都会回到服务端的版本。
   */
  applySnapshot(streams: ServerSnapshot[]): void {
    const incoming = new Set(streams.map((stream) => stream.key));
    for (const key of this.slices.keys()) {
      if (!incoming.has(key)) {
        this.slices.delete(key);
        this.scheduleNotify(key);
      }
    }
    for (const s of streams) {
      this.slices.set(s.key, {
        text: s.text,
        items: [...s.items],
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        ...(s.live ? { live: { ...s.live, stage: { ...s.live.stage } } } : {}),
      });
      this.scheduleNotify(s.key);
    }
  }

  /**
   * 应用一条增量事件。
   *
   * `started` 重置该 key 的内容；其余事件在现有内容上累加，没有前置 `started` 时也能凭空建出一条流
   * （默认 `generating`），这样重连只收到增量也不会丢显示。
   */
  applyEvent(event: ServerEvent): void {
    const prev = this.slices.get(event.key) ?? { text: "", items: [], status: "generating" };
    switch (event.type) {
      case "live_stage":
        this.slices.set(event.key, {
          ...prev,
          live: { stage: event.stage, preview: "", reasoning: "" },
        });
        break;
      case "live_state":
        if (prev.live)
          this.slices.set(event.key, {
            ...prev,
            live: { ...prev.live, stage: { ...prev.live.stage, state: event.state } },
          });
        break;
      case "preview_delta":
        if (prev.live)
          this.slices.set(event.key, {
            ...prev,
            live: { ...prev.live, preview: prev.live.preview + event.delta },
          });
        break;
      case "preview_replace":
        if (prev.live)
          this.slices.set(event.key, { ...prev, live: { ...prev.live, preview: event.text } });
        break;
      case "reasoning_delta":
        if (prev.live)
          this.slices.set(event.key, {
            ...prev,
            live: { ...prev.live, reasoning: prev.live.reasoning + event.delta },
          });
        break;
      case "text_replace":
        this.slices.set(event.key, {
          ...prev,
          text: event.text,
          ...(prev.live ? { live: { ...prev.live, preview: "" } } : {}),
        });
        break;
      case "started":
        this.slices.set(event.key, { text: "", items: [], status: "generating" });
        break;
      case "delta":
        // 终态之后又收到增量（重连竞态，少见）就把这条流重新打开，别把后到的正文丢掉。
        this.slices.set(event.key, {
          ...prev,
          text: prev.text + event.delta,
          status: "generating",
        });
        break;
      case "item":
        this.slices.set(event.key, {
          ...prev,
          items: [...prev.items, event.item],
          status: "generating",
        });
        break;
      case "done":
        this.slices.set(event.key, { ...prev, status: "done" });
        break;
      case "error":
        this.slices.set(event.key, {
          ...prev,
          status: "error",
          error: event.error,
          ...(prev.live ? { live: { ...prev.live, preview: "" } } : {}),
        });
        break;
    }
    this.scheduleNotify(event.key);
  }

  /** 合并窗口到期后一次性通知；测试与卸载前可显式冲刷。 */
  flushNotifications(): void {
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    const keys = [...this.pendingNotifies];
    this.pendingNotifies.clear();
    for (const key of keys) this.emit(key);
  }

  /** 登记待通知 key；已有合并窗口时不重建定时器。 */
  private scheduleNotify(key: string): void {
    this.pendingNotifies.add(key);
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(
      () => this.flushNotifications(),
      GENERATION_STREAM_NOTIFY_INTERVAL_MS,
    );
  }
}

const StoreContext = createContext<GenerationStreamStore | null>(null);

/**
 * 建立并持有一个项目级 store 与它唯一的 EventSource；挂在项目布局里，项目内导航不会重建连接。
 *
 * 收到 `snapshot` 整份对齐 store，收到 `generation` 应用增量。连接出错只打日志：EventSource 会自己重连，
 * 服务端重连后重发快照，store 自然对齐。卸载时关掉连接；store 随组件一起丢弃。
 */
export function GenerationStreamProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: React.ReactNode;
}) {
  const [store] = useState(() => new GenerationStreamStore());

  useEffect(() => {
    // 页面隐藏超过宽限期会断流（避免多标签页占满同源 6 连接）；重新可见时重连，
    // 服务端在连接建立后重发完整快照，store 随之对齐，无需额外补偿。
    return keepStreamWhileVisible({
      open: () => {
        const source = new EventSource(`/api/projects/${projectId}/generation/stream`);
        source.addEventListener("snapshot", (event) => {
          const data = parse<{ streams?: ServerSnapshot[] }>(event);
          if (data?.streams) store.applySnapshot(data.streams);
        });
        source.addEventListener("generation", (event) => {
          const data = parse<ServerEvent>(event);
          if (data && "type" in data) store.applyEvent(data);
        });
        source.onerror = (event) => {
          console.error("Generation stream EventSource error:", event);
          // EventSource 会自动重连；服务端在重连后重发一份新快照，store 随之对齐。
        };
        return source;
      },
    });
  }, [projectId, store]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

/**
 * 订阅一条流的实时内容；没有这条流（或已被清掉）时返回 null。
 *
 * `key` 传 null/undefined 时不订阅，调用方可以按「有没有选中对象」直接传。SSR 快照固定为 null，
 * 服务端渲染不渲染流内容。
 */
export function useGenerationStream(key: string | null | undefined): GenerationStreamSlice | null {
  const store = useContext(StoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store && key ? store.subscribe(key, cb) : () => {}),
    [store, key],
  );
  const getSnapshot = useCallback(() => (store && key ? store.get(key) : null), [store, key]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/**
 * 订阅 key 以 `prefix` 开头的全部流（如 `episode_script:`）。
 *
 * 给「目标行还没建出来」的场景用——例如 agent 正在新写一集剧本，列表里还没有那一行，面板也要能显示进度。
 * 无命中时返回共享的空数组，引用稳定。
 */
export function useGenerationStreamsByPrefix(prefix: string): KeyedGenerationStreamSlice[] {
  const store = useContext(StoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store ? store.subscribeAll(cb) : () => {}),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getMatching(prefix) : EMPTY_MATCHES),
    [store, prefix],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_MATCHES);
}

/** 这条流是否还在产出；为真时输出区应只读，别让用户编辑一个正在被覆盖的正文。 */
export function isStreaming(slice: GenerationStreamSlice | null | undefined): boolean {
  return slice?.status === "generating";
}

/** 把 SSE 消息解析成 JSON；不是 MessageEvent、data 不是字符串或 JSON 坏了都返回 null。 */
function parse<T>(event: Event): T | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;
  try {
    return JSON.parse(event.data) as T;
  } catch {
    return null;
  }
}
