/**
 * 布局 blob 的防抖写入器：老数据安全的 merge，加上一次 409（版本冲突）重试。
 *
 * `read`/`write` 由调用方注入——生产接共享 API 客户端，测试注入假实现——
 *   因此本模块自己不 import query 层（D-028）。
 */

import { pruneRatios } from "./canvasMediaRatio";
import { mergeLayoutBlob } from "./canvasViewPreferences";

/** 一次写入的结果；`conflict` 为真表示服务端版本冲突（HTTP 409），值得重读重写一次。 */
export type LayoutWriteOutcome = { ok: true } | { ok: false; conflict: boolean };

export interface LayoutWriterDeps {
  /** 读服务端当前的布局 blob */
  read: () => Promise<Record<string, unknown>>;
  /** 整份写回，并报告服务端是否拒绝版本 */
  write: (blob: Record<string, unknown>) => Promise<LayoutWriteOutcome>;
  /** 防抖延迟（ms），默认 600，与已有的位置/视口保存器一致 */
  delayMs?: number;
  onError?: () => void;
  /** 传了就每次写前把 blob 里的 `mediaRatios` 裁剪到这些 key */
  liveMediaRatioKeys?: () => string[];
}

export interface LayoutWriter {
  /** 把 `patch` 合并进待写内容，并（重新）安排一次防抖写入 */
  queue: (patch: Record<string, unknown>) => void;
  /** 取消防抖计时器，立即写入 */
  flush: () => Promise<void>;
}

/** 默认防抖延迟（ms）：600 与页面里 `persist` 的定时器同值，避免两处节奏不一致。 */
const DEFAULT_DELAY_MS = 600;

/** 判断是否为普通对象（可合并的 blob）；数组与 null 都不算。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 按需裁剪 `mediaRatios` 后返回新 blob。
 *
 * 没传 `liveMediaRatioKeys` 或 `mediaRatios` 不是对象时原样返回；裁剪后复制一份，
 * 不改调用方传进来的 blob。
 */
function withPrunedMediaRatios(
  blob: Record<string, unknown>,
  liveMediaRatioKeys: (() => string[]) | undefined,
): Record<string, unknown> {
  if (!liveMediaRatioKeys || !isRecord(blob.mediaRatios)) return blob;
  const pruned = pruneRatios(blob.mediaRatios as Record<string, number>, liveMediaRatioKeys());
  return { ...blob, mediaRatios: pruned };
}

/**
 * 创建防抖的布局写入器：正常写入把待写 patch 合并到服务端当前 blob 后一次发出；
 * 409 冲突时先重读、把 patch 合并到新 blob，再重试一次（只一次）。
 *
 * 任何失败都会把待写内容重新排队并回调 `deps.onError`，同时在内存状态保留的前提下
 * 抛给调用方，让界面提示保存失败；写入按 tail 串行，不会并发覆盖。
 */
export function createLayoutWriter(deps: LayoutWriterDeps): LayoutWriter {
  const delayMs = deps.delayMs ?? DEFAULT_DELAY_MS;
  let pendingPatch: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail: Promise<void> = Promise.resolve();
  const runWrite = async () => {
    const patch = pendingPatch;
    pendingPatch = null;
    if (!patch) return;
    try {
      // 每次都重读：别的画布写入可能刚改过位置或偏好，直接用旧快照会覆盖它们。
      const base = await deps.read();
      const next = withPrunedMediaRatios(mergeLayoutBlob(base, patch), deps.liveMediaRatioKeys);
      let result = await deps.write(next);
      if (!result.ok && result.conflict) {
        const fresh = await deps.read();
        result = await deps.write(
          withPrunedMediaRatios(mergeLayoutBlob(fresh, patch), deps.liveMediaRatioKeys),
        );
      }
      if (!result.ok) throw new Error("canvas_layout_save_failed");
    } catch (error) {
      // 把这次的 patch 并回待写内容，且放在后面（`patch` 是较旧的一次），下次写入不会丢它。
      pendingPatch = pendingPatch ? mergeLayoutBlob(patch, pendingPatch) : patch;
      deps.onError?.();
      throw error;
    }
  };
  /**
   * 立即写入：清掉计时器，排到 tail 之后串行执行。
   *
   * tail 只吸收错误（`catch(() => {})`），所以后续写入不会被前一次的失败卡住；
   * 返回的是本次写的 Promise，失败会抛给调用方。
   */
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    const next = tail.then(runWrite, runWrite);
    tail = next.catch(() => {});
    return next;
  };
  return {
    queue(patch) {
      // 多个 patch 按到达顺序合并（新的盖住旧的字段），再重置防抖计时。
      pendingPatch = pendingPatch ? mergeLayoutBlob(pendingPatch, patch) : patch;
      clearTimeout(timer);
      timer = setTimeout(() => {
        // 定时器触发的写入没人接收 Promise，失败已由 onError 上报，这里吞掉避免 unhandled rejection。
        void flush().catch(() => {});
      }, delayMs);
    },
    flush,
  };
}
