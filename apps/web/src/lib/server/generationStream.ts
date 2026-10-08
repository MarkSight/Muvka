/**
 * 进行中的长文本生成的进程内注册表：任何界面都能回放已经流出的内容，并接着 tail 后续增量。
 * 与 {@link createAgentTurnRegistry} 同一形状，区别是这里服务后台任务 worker 与 agent 写出的文档，
 * 而不是整轮聊天。
 *
 * 流由 `projectId` + 流 key `${kind}:${id}` 标识（如 `chapter:chp_1`、`bible:nov_1`、`events:chp_9`、
 * `episode_script:ep_4`）。生产方（任务 worker、agent 流桥）推文本增量或已校验的结构化条目；
 * 项目级 SSE 路由与客户端 hook 消费它们。
 * 事件顺序固定为 `started → delta/item → done | error`，`begin` 在生成开始时发出，不等首个 token。
 * 数据库仍是事实来源——这些缓冲只是尽力而为的实时反馈，完结后短暂保留即清掉；
 * 重连的消费方应先用 `snapshot`/`get` 补齐，再订阅增量。
 */

/** 流状态；`generating` 是唯一可继续写入的状态，`done`/`error` 都是终态且会被定时清掉。 */
import type {
  GenerationLive,
  GenerationLiveEvent,
  GenerationLiveStage,
} from "@/lib/generationStreamLive";

export type GenerationStreamStatus = "generating" | "done" | "error";

/** 快照：供 SSE 重连或初次订阅时补齐已生成内容。 */
export interface GenerationStreamSnapshot {
  key: string;
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  /** 仅 `error` 状态有值，是失败原因文本。 */
  error?: string;
  /** 流开始时间，epoch 毫秒。 */
  startedAt: number;
  live?: GenerationLive;
}

/** 流事件；顺序约定为 `started → delta/item… → done | error`。 */
export type GenerationStreamEvent =
  | GenerationLiveEvent
  | { type: "started"; key: string }
  | { type: "delta"; key: string; delta: string }
  | { type: "item"; key: string; item: unknown }
  | { type: "done"; key: string }
  | { type: "error"; key: string; error: string };

/** 流事件监听者；监听者抛错会被 `emit` 吞掉，不影响生产方与其它监听者。 */
type Listener = (event: GenerationStreamEvent) => void;

/** 流的内存形态。 */
interface Stream {
  live?: GenerationLive;
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
  startedAt: number;
  /** 终态后的清退定时器；被 `unref`，见 {@link scheduleEvict}。 */
  evictTimer?: ReturnType<typeof setTimeout>;
}

/** 项目级通道：同项目的流与监听者放在一起，天然按项目隔离（D-024）。 */
interface ProjectChannel {
  streams: Map<string, Stream>;
  listeners: Set<Listener>;
}

/** 注册表选项。 */
export interface GenerationStreamRegistryOptions {
  /** 终态流为晚到的订阅者保留多久，单位毫秒。 */
  retainMs?: number;
}

/** 创建注册表：默认保留窗口 30 秒（够页面重连），`retainMs <= 0` 时流一结束就删。 */
export function createGenerationStreamRegistry(options: GenerationStreamRegistryOptions = {}) {
  const retainMs = options.retainMs ?? 30_000;
  const projects = new Map<string, ProjectChannel>();

  /** 取（或按需创建）项目通道；项目之间互不可见。 */
  function channel(projectId: string): ProjectChannel {
    let ch = projects.get(projectId);
    if (!ch) {
      ch = { streams: new Map(), listeners: new Set() };
      projects.set(projectId, ch);
    }
    return ch;
  }

  /** 广播给本项目的监听者；单个监听者抛错只被吞掉，不能带坏生产方与其它监听者。 */
  function emit(ch: ProjectChannel, event: GenerationStreamEvent): void {
    for (const listener of ch.listeners) {
      try {
        listener(event);
      } catch {
        // 监听者自己出问题，不能影响生产方
      }
    }
  }

  /**
   * 排在终态后清退缓冲。用「同一对象身份」判断，避免把清退期间新开的同名流删掉；
   * 定时器 unref，不为了让缓冲过期而拖住进程退出。
   */
  function scheduleEvict(projectId: string, key: string): void {
    const ch = projects.get(projectId);
    const stream = ch?.streams.get(key);
    if (!ch || !stream) return;
    if (stream.evictTimer) clearTimeout(stream.evictTimer);
    if (retainMs <= 0) {
      ch.streams.delete(key);
      return;
    }
    stream.evictTimer = setTimeout(() => {
      // 只有还是同一个已结束的流才清
      if (ch.streams.get(key) === stream) ch.streams.delete(key);
    }, retainMs);
    // 不为了让一个缓冲过期而让进程活着
    stream.evictTimer?.unref?.();
  }

  return {
    /** 开始新阶段清空未提交预览与该阶段推理，保存正文保持。 */
    setLiveStage(projectId: string, key: string, stage: GenerationLiveStage): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.live = { stage, preview: "", reasoning: "" };
      emit(ch, { type: "live_stage", key, stage });
    },
    setLiveState(projectId: string, key: string, state: GenerationLiveStage["state"]): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream?.live || stream.status !== "generating" || stream.live.stage.state === state)
        return;
      stream.live.stage = { ...stream.live.stage, state };
      emit(ch, { type: "live_state", key, state });
    },
    appendPreview(projectId: string, key: string, delta: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!delta || !stream?.live || stream.status !== "generating") return;
      stream.live.preview += delta;
      emit(ch, { type: "preview_delta", key, delta });
    },
    replacePreview(projectId: string, key: string, text: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream?.live || stream.status !== "generating") return;
      stream.live.preview = text;
      emit(ch, { type: "preview_replace", key, text });
    },
    appendReasoning(projectId: string, key: string, delta: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!delta || !stream?.live || stream.status !== "generating") return;
      stream.live.reasoning += delta;
      emit(ch, { type: "reasoning_delta", key, delta });
    },
    /** 一次替换保存正文并清预览，避免提交瞬间把相同段落显示两份。 */
    replaceText(projectId: string, key: string, text: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.text = text;
      if (stream.live) stream.live.preview = "";
      emit(ch, { type: "text_replace", key, text });
    },
    /** 开始（或重开）一条流，丢弃旧缓冲；随即发出 `started`，不等首 token。 */
    begin(projectId: string, key: string): void {
      const ch = channel(projectId);
      const prev = ch.streams.get(key);
      if (prev?.evictTimer) clearTimeout(prev.evictTimer);
      ch.streams.set(key, { text: "", items: [], status: "generating", startedAt: Date.now() });
      emit(ch, { type: "started", key });
    },

    /** 追加文本增量；空串忽略，流不存在或已终结也忽略（不隐式建流）。 */
    appendText(projectId: string, key: string, delta: string): void {
      if (!delta) return;
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.text += delta;
      emit(ch, { type: "delta", key, delta });
    },

    /** 推入一个已校验的结构化条目；流不存在或已终结时忽略。 */
    pushItem(projectId: string, key: string, item: unknown): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.items.push(item);
      emit(ch, { type: "item", key, item });
    },

    /** 正常结束：只有还在 `generating` 的流会迁移到 `done`，重复调用无副作用。 */
    finish(projectId: string, key: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.status = "done";
      emit(ch, { type: "done", key });
      scheduleEvict(projectId, key);
    },

    /** 失败结束：记下原因文本并迁移到 `error`；已经终结的流不覆盖。 */
    fail(projectId: string, key: string, reason: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.status = "error";
      if (stream.live) stream.live.preview = "";
      stream.error = reason;
      emit(ch, { type: "error", key, error: reason });
      scheduleEvict(projectId, key);
    },

    /** 项目内所有在用/刚结束流的当刻副本；没有该项目的通道时返回空数组。 */
    snapshot(projectId: string): GenerationStreamSnapshot[] {
      const ch = projects.get(projectId);
      if (!ch) return [];
      return [...ch.streams.entries()].map(([key, s]) => ({
        key,
        text: s.text,
        items: [...s.items],
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        startedAt: s.startedAt,
        ...(s.live ? { live: { ...s.live, stage: { ...s.live.stage } } } : {}),
      }));
    },

    /** 单条流的当刻副本；不存在（或已清退）返回 null。 */
    get(projectId: string, key: string): GenerationStreamSnapshot | null {
      const stream = projects.get(projectId)?.streams.get(key);
      if (!stream) return null;
      return {
        key,
        text: stream.text,
        items: [...stream.items],
        status: stream.status,
        ...(stream.error ? { error: stream.error } : {}),
        startedAt: stream.startedAt,
        ...(stream.live ? { live: { ...stream.live, stage: { ...stream.live.stage } } } : {}),
      };
    },

    /** 订阅项目通道；返回取消订阅函数（SSE 连接关闭时必须调用，否则监听者集合会一直增长）。 */
    subscribe(projectId: string, listener: Listener): () => void {
      const ch = channel(projectId);
      ch.listeners.add(listener);
      return () => {
        ch.listeners.delete(listener);
      };
    },
  };
}

/** 注册表实例类型；生产用单例，测试可用 {@link createGenerationStreamRegistry} 造隔离实例。 */
export type GenerationStreamRegistry = ReturnType<typeof createGenerationStreamRegistry>;

/**
 * 进程级单例，任务 worker、agent 流桥与 SSE 路由共用。挂在 `globalThis` 上是因为运行时给每个
 * 路由处理器单独打包：普通模块级单例会让后台 worker（由 `serverContext` 启动）与 SSE 路由拿到不同实例，
 * 路由就永远看不到 worker 的增量。与 `serverContext` 固定 db/taskCenter 是同一做法。
 */
const globalRef = globalThis as unknown as {
  __markartlandGenerationStream?: GenerationStreamRegistry;
};
if (!globalRef.__markartlandGenerationStream) {
  globalRef.__markartlandGenerationStream = createGenerationStreamRegistry();
}
/** 生产用单例；所有生产方与消费方都必须经由它，别自建注册表。 */
export const generationStream: GenerationStreamRegistry = globalRef.__markartlandGenerationStream;

/** 兼容既有引用方保留的转出；权威定义在客户端同名的 `lib/generationStreamKey`（见文件头）。 */
export { generationStreamKey } from "@/lib/generationStreamKey";
