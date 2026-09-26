/**
 * 候选条的分区与显隐判据：哪些候选给缩略图、失败几件、要不要显示整条。
 *
 * 纯函数模块：无 React、无查询、无副作用。分支表见
 * `docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md` 的第 6～8 行，用例见
 * `mediaCandidateStripModel.test.ts`（该测试另按源码文本扫描 `MediaCandidateStrip.tsx`）。
 */

/** 参与分区的最小候选形状；真实候选类型多出的字段原样带进结果。 */
export interface CandidatePartitionInput {
  id: string;
  state: string;
  /** 失败原因，可能为空串或缺省；只用于给摘要行取一句提示。 */
  errorReason?: string | null;
  /** 创建时间，epoch 毫秒；缺省按 0 参与排序，不报错。 */
  createdAt?: number;
}

/** 分区结果。`visible` 是唯一会拿到缩略图的一组。 */
export interface CandidatePartition<T extends CandidatePartitionInput> {
  /** 最新的在前，已剔除失败项——只有这些会渲染成格子。 */
  visible: T[];
  failedCount: number;
  /** 失败项里第一条非空原因，用作摘要行的 tooltip；没有就是 null。 */
  failureReason: string | null;
}

/**
 * 把候选分成「可展示」与「失败」两组，并取一条失败原因。
 *
 * 失败的候选不占缩略图位：一条轨烧掉十二次尝试原来会渲染十二个空的比例框，现在折成一行
 * 「N 个候选失败」。`failureReason` 按 `createdAt` 从新到旧找第一条非空原因。
 */
export function partitionCandidates<T extends CandidatePartitionInput>(
  candidates: T[],
): CandidatePartition<T> {
  const sorted = [...candidates].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const visible = sorted.filter((candidate) => candidate.state !== "failed");
  const failed = sorted.filter((candidate) => candidate.state === "failed");
  const failureReason =
    failed.map((candidate) => candidate.errorReason?.trim()).find((reason) => !!reason) ?? null;
  return { visible, failedCount: failed.length, failureReason };
}

/**
 * 判断候选条要不要渲染。
 *
 * 判据建立在「可见」候选上：宿主的主预览已经显示了唯一一张成片，所以单张成片不再单独开一条；
 * 音频相反，一条就值得显示（音频没有主预览画面）。失败摘要行与回填入口任何时候都值得占一行。
 */
export function shouldRenderCandidateStrip(input: {
  visibleCount: number;
  failedCount: number;
  isAudio: boolean;
  hasBackfillEntry: boolean;
}): boolean {
  if (input.hasBackfillEntry || input.failedCount > 0) return true;
  return input.isAudio ? input.visibleCount > 0 : input.visibleCount > 1;
}
