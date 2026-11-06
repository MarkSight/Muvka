/**
 * 从实时的 provider 注册表与连接配置生成调度器的 `PoolPolicy`：每条启用的模型连接是一个受管执行池。
 *
 * 池键、并发、速率与优先级每次调度都重新读取，改配置在下一个调度 tick 生效（不改正在跑的任务，
 * 也不需要重启）。派发不再由健康探测把关：探测抖动会把已提交的任务无限期挂在队列里；
 * 宁可让真正连不上的后端快速失败，也不要静默挂住。
 * 本地端点（LM Studio / ComfyUI）共用本机算力，由进程级的 `LocalEndpointLease` 串行化。
 */
import { type MuvkaDb, chapters, modelBindings, providerConfigs, providerTrials } from "@muvka/db";
import { type ProviderDef, resolveEffectiveConcurrency } from "@muvka/shared";
import type { PoolPolicy, TaskRow } from "@muvka/tasks";
import { and, eq, isNull } from "drizzle-orm";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { findVisibleProviderDefinition, visibleProviderDefinitions } from "./providerDefinitions";

/** 任务类型消费的 provider 能力；`null` = 不进任何 provider 池（如 export）。 */
const TYPE_KIND: Record<string, "image" | "video" | "tts" | "text" | "transcription" | null> = {
  creative_document_generation: "text",
  story_bible_generation: "text",
  chapter_outline_generation: "text",
  chapter_writing: "text",
  chapter_event_extraction: "text",
  asset_extraction: "text",
  prompt_generation: "text",
  // Legacy: 只用于排空旧任务——不再有代码创建该类型（见 workers.ts 里的 RETIRED 注册），
  // 视频轨提示词现在跑 `prompt_generation`（池键分支有单独处理）。保留 "text" 是为了让退役前
  // 创建的任务在重启后仍走正确的池排空，而不是不受限地跑。满足「旧库不再有该类型的非终态行」
  // 后删除该映射。
  video_prompt_generation: "text",
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_generation: "video",
  voice_binding: "tts",
  tts_generation: "tts",
  voice_design: "tts",
  voice_clone_prepare: "tts",
  sound_recipe_render: null,
  export: null,
  // 精修调图片模型；宫格切分与配音剪辑、归档导入、兼容预览是纯本地处理，不进 provider 池。
  image_refinement: "image",
  image_grid_split: null,
  // 视觉说明与节奏小结走文本模型；解析不到文本连接时进共享本地池。
  reference_breakdown: "text",
  speech_transcription: "transcription",
  project_archive_import: null,
  media_compat_preview: null,
  audio_candidate_edit: null,
};

/** 派发优先级：数字越小越先派发（先放行便宜的文本，再图片，最后长视频）；数值只有顺序含义。 */
const TYPE_PRIORITY: Record<string, number> = {
  creative_document_generation: 0,
  story_bible_generation: 0,
  chapter_outline_generation: 0,
  chapter_writing: 0,
  chapter_event_extraction: 0,
  asset_extraction: 0,
  prompt_generation: 0,
  video_prompt_generation: 0,
  voice_binding: 1,
  tts_generation: 1,
  voice_design: 1,
  voice_clone_prepare: 1,
  sound_recipe_render: 1,
  speech_transcription: 1,
  audio_candidate_edit: 1,
  image_refinement: 2,
  image_grid_split: 2,
  asset_image_generation: 2,
  derived_asset_generation: 2,
  storyboard_image_generation: 2,
  image_flow_generation: 2,
  video_generation: 3,
  // 拉片是长时本地处理，排在视频生成之后、导出之前，不挤占交互性生成。
  reference_breakdown: 4,
  export: 5,
};

/** 需要媒体序列键的任务类型 → 媒体种类；同一种类的同一目标共用一个序列键，因此互斥。 */
const MEDIA_SERIAL_KIND: Record<string, "image" | "video" | "audio" | undefined> = {
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_prompt_generation: "video",
  video_generation: "video",
  delivery_assembly: "video",
  voice_binding: "audio",
  tts_generation: "audio",
  voice_design: "audio",
  voice_clone_prepare: "audio",
  sound_recipe_render: "audio",
  // 写同一目标的任务接入既有 media 序列键：精修 / 宫格与该目标的常规出图互斥，
  // 剪辑与 tts 同键，拉片与识别按拉片 id 各自一把。
  image_refinement: "image",
  image_grid_split: "image",
  reference_breakdown: "video",
  speech_transcription: "audio",
  audio_candidate_edit: "audio",
};

/** 本地端点种类；两种服务都跑在本机，共用同一把租约。 */
export type LocalEndpointKind = "lmstudio" | "comfyui";

/** 本地端点租约选项；排队无截止时间，主动取消由调用方信号负责。 */
export type LocalEndpointLeaseOptions = {
  /** 从一种本地端点切到另一种前等待的冷却时间，单位毫秒，缺省 60_000。 */
  switchWaitMs?: number;
  signal?: AbortSignal;
};

/** `globalThis` 上的单例键；前缀式命名避免与其他全局状态相撞。 */
const LOCAL_ENDPOINT_LEASE_GLOBAL_KEY = "__muvka_local_endpoint_lease__";

/**
 * 本地端点互斥租约：同一时刻只允许一种本地端点持锁（可重入计数），换种类前先等
 * `switchWaitMs` 冷却。
 *
 * 并发语义：`acquire` 返回释放函数，重复调用释放函数只生效一次；计数归零才允许他人取锁。
 * 用途：调用方用 `runWithLocalEndpointLease` 包住整段本地调用，不要手工管理。
 */
class LocalEndpointLease {
  private activeKind: LocalEndpointKind | null = null;
  private activeCount = 0;
  private lastKind: LocalEndpointKind | null = null;
  private switchReadyAt = 0;
  private readonly waiters = new Set<() => void>();

  /** 唤醒所有等在租约上的调用方；它们会重新检查能否获取，而不是直接拿到锁。 */
  private notify(): void {
    for (const wake of this.waiters) wake();
  }

  /** 持锁期间等释放通知；冷却期间等剩余时长。取消时清理监听与计时器。 */
  private waitForChange(delayMs: number | undefined, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (cancelled: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
        if (cancelled) reject(new Error("cancelled"));
        else resolve();
      };
      const wake = () => finish(false);
      const onAbort = () => finish(true);
      this.waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else if (delayMs !== undefined) timer = setTimeout(wake, delayMs);
    });
  }

  /** 当前是否可以取得该种类的租约：已有持有者时必须同种；换种要等冷却时间过。 */
  private canAcquire(kind: LocalEndpointKind, now: number): boolean {
    if (this.activeKind !== null && this.activeKind !== kind) return false;
    if (this.activeKind === kind) return true;
    if (this.lastKind === null || this.lastKind === kind) return true;
    return now >= this.switchReadyAt;
  }

  /** 取租约；同种可重入，跨种等释放与冷却，等待本身不会超时。 */
  async acquire(
    kind: LocalEndpointKind,
    options: LocalEndpointLeaseOptions = {},
  ): Promise<() => void> {
    if (options.signal?.aborted) throw new Error("cancelled");
    const switchWaitMs = Math.max(0, options.switchWaitMs ?? 60_000);
    while (!this.canAcquire(kind, Date.now())) {
      await this.waitForChange(
        this.activeKind === null ? Math.max(1, this.switchReadyAt - Date.now()) : undefined,
        options.signal,
      );
    }

    if (this.activeKind === null && this.lastKind !== kind && this.lastKind !== null) {
      this.switchReadyAt = Math.max(this.switchReadyAt, Date.now() + switchWaitMs);
      // 无关唤醒不代表冷却完成，醒来后重新检查互斥和剩余冷却时间。
      while (!this.canAcquire(kind, Date.now())) {
        await this.waitForChange(
          this.activeKind === null ? Math.max(1, this.switchReadyAt - Date.now()) : undefined,
          options.signal,
        );
      }
    }
    if (options.signal?.aborted) throw new Error("cancelled");

    this.activeKind = kind;
    this.activeCount += 1;
    this.lastKind = kind;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      if (this.activeCount === 0) {
        this.activeKind = null;
        this.switchReadyAt = Date.now();
      }
      this.notify();
    };
  }

  /** 取租约执行一段操作并在 `finally` 释放；操作抛错也会释放。 */
  async run<T>(
    kind: LocalEndpointKind,
    operation: () => Promise<T> | T,
    options: LocalEndpointLeaseOptions = {},
  ): Promise<T> {
    const release = await this.acquire(kind, options);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

const processGlobal = globalThis as typeof globalThis &
  Record<string, LocalEndpointLease | undefined>;

/**
 * 取进程级租约单例：挂在 `globalThis` 上，保证整个进程只有一把锁（模块可能被重复求值，
 * 每份模块状态各持一把锁等于没有互斥）。
 */
export function getLocalEndpointLease(): LocalEndpointLease {
  const existing = processGlobal[LOCAL_ENDPOINT_LEASE_GLOBAL_KEY];
  if (existing) return existing;
  const created = new LocalEndpointLease();
  processGlobal[LOCAL_ENDPOINT_LEASE_GLOBAL_KEY] = created;
  return created;
}
/** 进程级共享实例；进程内所有本地端点调用都排在这一把租约上。 */
export const localEndpointLease = getLocalEndpointLease();

/** provider id → 本地端点种类；非本地 provider 返回 `null`，表示不需要串行化。 */
export function localEndpointKindForProvider(providerId: string): LocalEndpointKind | null {
  if (providerId === "lmstudio") return "lmstudio";
  if (providerId === "comfyui") return "comfyui";
  return null;
}

/**
 * 提交成功后是否可以立刻释放任务中心的 provider 槽位。
 *
 * 本地 ComfyUI 在 `/prompt` 被接受后 GPU 作业仍在跑；此时释放槽位会让另一个 workflow
 * 挤进同一块 GPU，并发的 H3 作业能把显存吃满。远端的异步 provider 可以在轮询期间释放槽位。
 */
export function shouldReleaseSchedulingSlotAfterProviderSubmission(providerId: string): boolean {
  return providerId !== "comfyui";
}

/** 本地 provider 走租约执行，远端 provider 直接执行（不引入额外排队）。 */
export async function runWithLocalEndpointLease<T>(
  providerId: string,
  operation: () => Promise<T> | T,
  options: LocalEndpointLeaseOptions = {},
): Promise<T> {
  const kind = localEndpointKindForProvider(providerId);
  if (!kind) return operation();
  return localEndpointLease.run(kind, operation, options);
}

/**
 * 解析模型引用：标准形态是 `<providerId>::<modelName>`；没有分隔符时整串按模型名处理。
 * 以 `comfyui-image:` / `comfyui-video:` 开头的模型名一律归到 comfyui provider。
 */
function parseProviderRef(raw?: string | null): { providerId?: string; modelName?: string } {
  if (!raw) return {};
  let providerId: string | undefined;
  let rest = raw;
  const sep = raw.indexOf("::");
  if (sep !== -1) {
    providerId = raw.slice(0, sep) || undefined;
    rest = raw.slice(sep + 2);
  }
  if (/^comfyui-(image|video):/.test(rest)) return { providerId: "comfyui", modelName: rest };
  return { providerId, modelName: rest };
}

/** 池键里 providerId 与 configId 的分隔符。 */
const POOL_KEY_SEPARATOR = "::";

/** 拆池键 `${providerId}::${configId}`；没有分隔符时整串是 providerId，configId 为 null。 */
function decodePoolKey(poolKey: string): { providerId: string; configId: string | null } {
  const sep = poolKey.indexOf(POOL_KEY_SEPARATOR);
  if (sep === -1) return { providerId: poolKey, configId: null };
  return { providerId: poolKey.slice(0, sep), configId: poolKey.slice(sep + 2) || null };
}

/**
 * 解析任务会用的启用连接，作用域限定在任务所属项目的所有者：
 * 个人连接优先、没有就用系统连接（同 `resolveJobProvider` 的顺序）。
 *
 * 解析顺序：`modelRef` 里的 providerId → `modelRef` 里的 modelName → 全局默认绑定
 * （`slot = default` 且 `projectId IS NULL`）→ 第一个提供该能力且有启用连接的 provider。
 * 返回胜出配置行自己的 id，让池键按凭证隔离并发与限流（同 provider 的两个连接互不挤占）。
 *
 * @see docs/designs/2026-08-20-用户绑定LLM连接隔离.md（D-024）
 */
function resolveProviderConfigForTask(
  db: MuvkaDb,
  kind: "image" | "video" | "tts" | "text" | "transcription",
  ownerId: string | null,
  modelRef?: string | null,
): { providerId: string; configId: string } | null {
  const tiered = enabledProviderConfigsForOwner(db, ownerId);
  const byProvider = new Map(tiered.map((entry) => [entry.config.providerId, entry.config.id]));
  // 定义按 owner 解析（个人注册的连接与内置 provider 一样有自己的执行池）。
  const definitions = visibleProviderDefinitions(db, ownerId);
  const offers = (id: string) =>
    definitions.find((p) => p.id === id)?.models.some((m) => m.kind === kind) ?? false;

  const sel = parseProviderRef(modelRef);
  if (sel.providerId && byProvider.has(sel.providerId) && offers(sel.providerId)) {
    const configId = byProvider.get(sel.providerId);
    if (configId) return { providerId: sel.providerId, configId };
  }
  if (sel.modelName) {
    for (const def of definitions) {
      const configId = byProvider.get(def.id);
      if (configId && def.models.some((m) => m.kind === kind && m.modelName === sel.modelName)) {
        return { providerId: def.id, configId };
      }
    }
  }
  const binding = db
    .select()
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, "default"),
        isNull(modelBindings.projectId),
      ),
    )
    .get();
  if (binding) {
    const configId = byProvider.get(binding.providerId);
    if (configId) return { providerId: binding.providerId, configId };
  }
  for (const def of definitions) {
    const configId = byProvider.get(def.id);
    if (configId && offers(def.id)) return { providerId: def.id, configId };
  }
  return null;
}

/** 生效并发：连接配置覆盖 → provider 默认值 → 1（无配置时至少允许一个）。 */
export function effectiveConcurrency(db: MuvkaDb, poolKey: string): number {
  const { providerId, configId } = decodePoolKey(poolKey);
  // 池键里带着配置行 id，因此能从它推回所有者——个人定义只对自己的所有者可见。
  const cfg = configId
    ? db.select().from(providerConfigs).where(eq(providerConfigs.id, configId)).get()
    : undefined;
  const def = connectionDefinitionForPool(db, providerId, cfg?.userId ?? null);
  // 与设置页共用同一个解析函数，界面显示的生效值就是这里的结果。
  return resolveEffectiveConcurrency(cfg?.concurrency, def?.defaultConcurrency).value;
}

/** 生效速率，单位 请求/分钟；0 表示不限速。 */
export function effectiveRateLimit(db: MuvkaDb, poolKey: string): number {
  const { providerId, configId } = decodePoolKey(poolKey);
  const cfg = configId
    ? db.select().from(providerConfigs).where(eq(providerConfigs.id, configId)).get()
    : undefined;
  const def = connectionDefinitionForPool(db, providerId, cfg?.userId ?? null);
  return cfg?.rateLimitPerMin ?? def?.defaultRateLimitPerMin ?? 0;
}

/**
 * 取池键背后的 provider 定义。池键由启用配置行构成，因此用那一行自己的 `userId`
 * 作为所有者范围去解析个人定义——不用调用方传入的 id，避免越权看到别人的连接。
 */
function connectionDefinitionForPool(
  db: MuvkaDb,
  providerId: string,
  ownerId: string | null,
): ProviderDef | undefined {
  return findVisibleProviderDefinition(db, ownerId, providerId) ?? undefined;
}

/**
 * 健康探测不再参与派发（见 `buildPoolPolicy` 里的 `healthy`）：探测抖动绝不能挂住整个池，
 * 让已提交的任务空转。保留为导出的空实现，是为了不改 `context.ts` 的启动接线；
 * 侧栏的连接指示灯另有 `/api/status/connections` 做实时探测。
 *
 * @param _db 未使用，保留以兼容调用点
 * @param _intervalMs 未使用
 */
export function startHealthLoop(_db: MuvkaDb, _intervalMs = 15_000): () => void {
  return () => {};
}

/** 取试生成任务背后的连接：试生成行冻结了 provider 与配置行，不重新解析模型引用。 */
function trialConnection(
  db: MuvkaDb,
  task: TaskRow,
): { providerId: string; configId: string } | null {
  const trialId = task.relatedObject?.kind === "provider_trial" ? task.relatedObject.id : null;
  if (!trialId) return null;
  const row = db
    .select({ providerId: providerTrials.providerId, configId: providerTrials.providerConfigId })
    .from(providerTrials)
    .where(eq(providerTrials.id, trialId))
    .get();
  return row ?? null;
}

/**
 * 装配调度策略。每个方法都是即时查询、没有缓存，因此配置改动在下一个调度 tick 生效。
 * 返回 `Partial<PoolPolicy>`，由任务中心与默认值合并。
 */
export function buildPoolPolicy(db: MuvkaDb): Partial<PoolPolicy> {
  /** 池键 = provider 连接；解析不到连接时返回 null，进共享的本地池。 */
  const poolKey = (task: TaskRow): string | null => {
    if (task.type === "prompt_generation" && task.relatedObject?.kind === "video_track") {
      // 这个任务的 `task.model` 是轨道自己的 VIDEO 模型，只给确定性的按 provider 提示词
      // FORMAT 层用——拿它去解析 "text" 池要么落空（视频 provider 一般没有 text 模型），
      // 要么更糟：碰巧匹配到别的 provider 的池。但它的叙事综合那一步确实通过项目默认
      // TEXT 模型调 LLM（见 workers.ts/llm.ts 的 synthesizeTrackNarrative /
      // defaultTextModelName），所以仍要限流，只是按 "text" 解析且不带模型提示，
      // 与 defaultTextModelName 自己的解析顺序一致（绑定 → 首个启用 provider）。
      // 这不是任务中心里嵌套的二次派发（叙事调用在本任务内联执行，不会另起任务），
      // 因此在这里设池不会造成池槽位死锁。
      const ownerId = resolveOwnerIdForProject(db, task.projectId);
      const resolved = resolveProviderConfigForTask(db, "text", ownerId, null);
      if (!resolved) return null;
      return `${resolved.providerId}${POOL_KEY_SEPARATOR}${resolved.configId}`;
    }
    // 试生成不属于任何项目（projectId 是空哨兵）：池按试生成行冻结的连接配置行计。
    if (task.type === "provider_trial") {
      const trial = trialConnection(db, task);
      return trial ? `${trial.providerId}${POOL_KEY_SEPARATOR}${trial.configId}` : null;
    }
    const kind = TYPE_KIND[task.type];
    if (!kind) return null;
    const ownerId = resolveOwnerIdForProject(db, task.projectId);
    const resolved = resolveProviderConfigForTask(db, kind, ownerId, task.model);
    if (!resolved) return null;
    return `${resolved.providerId}${POOL_KEY_SEPARATOR}${resolved.configId}`;
  };
  /**
   * 序列键：同一键同时只允许一个任务跑，防止两个写者改同一个目标。
   * 前缀决定互斥范围——同前缀的任务互斥，不同前缀即使目标相同也不互斥。
   */
  const serialKey = (task: TaskRow): string | null => {
    if (task.type === "creative_document_generation" && task.relatedObject) {
      return `creative_document:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
    if (task.type === "prompt_generation" && task.relatedObject) {
      return `prompt:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
    const mediaKind = MEDIA_SERIAL_KIND[task.type];
    if (mediaKind && task.relatedObject) {
      return `media:${mediaKind}:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
    // 同一连接同一时刻只跑一个试生成，序列键与池键用同一个配置行。
    if (task.type === "provider_trial") {
      const trial = trialConnection(db, task);
      return trial ? `provider-trial:${trial.configId}` : null;
    }
    // 项目包导入按目标项目互斥；兼容预览按缓存键互斥，同一份预览不会并发生成两次。
    if (task.type === "project_archive_import") return `project-import:${task.projectId}`;
    if (task.type === "media_compat_preview") {
      const cacheKey = task.payload?.cacheKey;
      return typeof cacheKey === "string" && cacheKey ? `media-preview:${cacheKey}` : null;
    }
    if (task.type !== "chapter_writing" || task.relatedObject?.kind !== "chapter") return null;
    // 同一本小说同时只写一章；payload 里的 novelId 优先，老任务行回落到查章节表。
    const payloadNovelId =
      task.payload && typeof task.payload === "object" && "novelId" in task.payload
        ? String(task.payload.novelId)
        : "";
    const novelId =
      payloadNovelId ||
      db
        .select({ novelId: chapters.novelId })
        .from(chapters)
        .where(and(eq(chapters.projectId, task.projectId), eq(chapters.id, task.relatedObject.id)))
        .get()?.novelId;
    return novelId ? `chapter_writing:${novelId}` : `chapter_writing:${task.projectId}`;
  };
  return {
    poolKey,
    concurrency: (poolKey) => effectiveConcurrency(db, poolKey),
    rateLimitPerMin: (poolKey) => effectiveRateLimit(db, poolKey),
    // 派发绝不由健康探测把关。周期性的 /system_stats ping 会因为 ComfyUI 正忙或
    // Tailscale 中转较慢而瞬时超时，若拿它挡池会让任务在队列里空转到天荒地老，
    // 而服务其实是好的。按产品要求：提交的生成任务立即派发；真正连不上的后端由
    // comfyClient 快速失败并抛带明确原因的 ComfyConnectionError。并发与限速才是
    // 仅有的派发约束。
    healthy: () => true,
    priority: (task) => TYPE_PRIORITY[task.type] ?? 2,
    serialKey,
  };
}
