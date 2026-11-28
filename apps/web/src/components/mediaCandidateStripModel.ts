/**
 * 候选条的分区与显隐判据：哪些候选给缩略图、要不要显示整条。
 *
 * 分区、显隐与采用 / 门禁判据都是纯函数（无 React、无查询）；末尾两个传输函数
 * （`adoptCandidatesSequentially`、`approveCandidateGate`）只拼接口调用，请求函数由调用方注入，
 * 缓存失效与错误展示归组件。失败候选一律不进 `visible`，但失败详情（条数、原因）不再由候选条
 * 呈现——失败原因只在任务中心显示（docs/designs/2026-10-09-生成失败详情收敛到任务中心.md，
 * 修订 docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 分支表 6～8 行）；采用 / 人工批准见
 * `docs/designs/2026-10-05-e2e-20集漫剧测试` 的 D-063、D-066；用例见
 * `mediaCandidateStripModel.test.ts`（该测试另按源码文本扫描 `MediaCandidateStrip.tsx`）。
 */

/** 参与分区的最小候选形状；真实候选类型多出的字段原样带进结果。 */
export interface CandidatePartitionInput {
  id: string;
  state: string;
  /** 创建时间，epoch 毫秒；缺省按 0 参与排序，不报错。 */
  createdAt?: number;
}

/** 采用与门禁判据需要的候选字段；真实候选类型是它的超集。 */
export interface CandidateAdoptionInput extends CandidatePartitionInput {
  /** 为真表示已被采用为当前版本。 */
  selected?: boolean;
  /** 没有文件路径的候选还不能看也不能采用。 */
  filePath: string | null;
  targetKind?: string;
  targetId?: string;
  /**
   * 视觉门禁状态，由宿主随候选一起提供（候选列表接口本身不带）：`pass` / `manual` / `unavailable` /
   * `unchecked` / `warn` / `fail`。缺省表示宿主没给，条上不显示状态也不给人工批准入口。
   */
  gateStatus?: string;
}

/** 分区结果。`visible` 是唯一会拿到缩略图的一组；失败候选被剔除且不另行汇总。 */
export interface CandidatePartition<T extends CandidatePartitionInput> {
  /** 最新的在前，已剔除失败项——只有这些会渲染成格子。 */
  visible: T[];
}

/**
 * 把候选分成「可展示」与「失败」两组。
 *
 * 失败的候选不占缩略图位：一条轨烧掉十二次尝试也不渲染空框；失败原因不在条上汇总，
 * 由任务中心按任务呈现（2026-10-09 生成失败详情收敛到任务中心 D-002）。
 */
export function partitionCandidates<T extends CandidatePartitionInput>(
  candidates: T[],
): CandidatePartition<T> {
  const sorted = [...candidates].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const visible = sorted.filter((candidate) => candidate.state !== "failed");
  return { visible };
}

/**
 * 判断候选条要不要渲染。
 *
 * 判据建立在「可见」候选上：宿主的主预览已经显示了唯一一张成片，所以单张成片不再单独开一条；
 * 音频相反，一条就值得显示（音频没有主预览画面）。回填入口任何时候都值得占一行。
 * 失败候选不参与判据：它们没有格子也没有摘要行，失败集合不撑开空条。
 */
export function shouldRenderCandidateStrip(input: {
  visibleCount: number;
  isAudio: boolean;
  hasBackfillEntry: boolean;
  /** 有可采用的候选但还没采用：宿主主预览只显示已采用的那张，所以单张也要开条给出采用入口。 */
  hasUnadopted?: boolean;
  /**
   * 有已采用、门禁无自动证据（unavailable / unchecked）的分镜图：人工批准入口只在候选条里渲染，
   * 唯一候选已采用时条若被隐藏，用户就找不到批准入口（F-105），所以单张也要开条。
   */
  hasApprovable?: boolean;
  /** 删除入口也只在候选条中，唯一已采用图片仍须可删除。 */
  hasDeletable?: boolean;
}): boolean {
  if (input.hasBackfillEntry || input.hasUnadopted || input.hasApprovable || input.hasDeletable)
    return true;
  return input.isAudio ? input.visibleCount > 0 : input.visibleCount > 1;
}

/** 能被采用：成功且有文件。 */
function isAdoptable(candidate: CandidateAdoptionInput): boolean {
  return candidate.state === "succeeded" && !!candidate.filePath;
}

/**
 * 要不要显示「选择一张采用」引导：存在可采用的候选而且没有任何一张已被采用。
 *
 * 新候选生成后不会自动成为当前版本，连续性引用与关键帧只认已采用的那张，所以必须明确提示。
 */
export function needsAdoption(candidates: CandidateAdoptionInput[]): boolean {
  return candidates.some(isAdoptable) && !candidates.some((candidate) => candidate.selected);
}

/**
 * 「全部采用最新候选」要采用的候选 id：按 `targetKind:targetId` 分组，只处理还没有已采用候选的目标，
 * 取每组里最新的可采用候选。没有目标信息的候选归为同一组。顺序按首次出现的目标。
 */
export function latestUnadoptedPerTarget(candidates: CandidateAdoptionInput[]): string[] {
  const groups = new Map<string, CandidateAdoptionInput[]>();
  for (const candidate of candidates) {
    const key = `${candidate.targetKind ?? ""}:${candidate.targetId ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), candidate]);
  }
  const ids: string[] = [];
  for (const group of groups.values()) {
    if (group.some((candidate) => candidate.selected)) continue;
    const newest = group
      .filter(isAdoptable)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
    if (newest) ids.push(newest.id);
  }
  return ids;
}

/**
 * 「人工批准为关键帧」按钮的出现条件：已采用的分镜图候选，成功且有文件，门禁状态是
 * `unavailable` / `unchecked`（没有自动证据）。`pass` / `manual` 已放行，`warn` / `fail`
 * 走连续性面板的确认流程，都不在这里批准；宿主没给门禁状态时不显示。
 */
export function canManuallyApprove(candidate: CandidateAdoptionInput): boolean {
  return (
    !!candidate.selected &&
    candidate.targetKind === "storyboard" &&
    isAdoptable(candidate) &&
    (candidate.gateStatus === "unavailable" || candidate.gateStatus === "unchecked")
  );
}

/**
 * 门禁状态的字典键；没有状态返回 null（不渲染）。`unavailable` 与 `unchecked` 对用户是同一件事——
 * 没有自动检查证据，所以合并显示为「未检查」；`warn` / `fail` 复用连续性面板既有文案。
 */
export function candidateGateLabelKey(
  status: string | undefined,
):
  | "candidateGatePass"
  | "candidateGateManual"
  | "candidateGateUnchecked"
  | "continuityGate_warn"
  | "continuityGate_fail"
  | null {
  switch (status) {
    case "pass":
      return "candidateGatePass";
    case "manual":
      return "candidateGateManual";
    case "unavailable":
    case "unchecked":
      return "candidateGateUnchecked";
    case "warn":
      return "continuityGate_warn";
    case "fail":
      return "continuityGate_fail";
    default:
      return null;
  }
}

/** 候选血缘的读模型形状（候选列表接口随衍生候选附带的 `derivation`）。 */
export interface CandidateDerivationInput {
  kind: string;
  sources: Array<{ role: string; sourceCandidateId: string | null; sourceExists: boolean }>;
}

/** 有角标文案的图片衍生方式；音频衍生方式（裁剪 / 拼接 / 变速）不在候选条的图片格里出现。 */
const LINEAGE_IMAGE_KINDS = ["inpaint", "mark_edit", "view_relight", "grid_split"] as const;

/**
 * 候选血缘角标：文案键沿用 `refineLineage_<kind>`，来源取 `base` 角色。
 * `parentExists` 为假（来源候选已删）时角标不可跳转，只在提示里说明来源已删除。
 * 没有 derivation（原生生成 / 上传）或音频衍生方式返回 null。
 */
export function candidateLineage(derivation: CandidateDerivationInput | undefined): {
  labelKey: `refineLineage_${(typeof LINEAGE_IMAGE_KINDS)[number]}`;
  parentCandidateId: string | null;
  parentExists: boolean;
} | null {
  if (!derivation) return null;
  const kind = LINEAGE_IMAGE_KINDS.find((candidate) => candidate === derivation.kind);
  if (!kind) return null;
  const base = derivation.sources.find((source) => source.role === "base");
  return {
    labelKey: `refineLineage_${kind}`,
    parentCandidateId: base?.sourceCandidateId ?? null,
    parentExists: !!base?.sourceCandidateId && base.sourceExists,
  };
}

/** 精修入口只给成功且有文件的图片候选；视频与音频没有精修。 */
export function canRefineCandidate(
  candidate: { state: string; filePath: string | null },
  mediaKind: string,
): boolean {
  return mediaKind === "image" && candidate.state === "succeeded" && !!candidate.filePath;
}

/** 进行中精修占位复用既有媒体占位态：排队 → `queued`，运行中 → `generating`。 */
export function pendingPreviewState(state: "queued" | "running"): "queued" | "generating" {
  return state === "running" ? "generating" : "queued";
}

/** 注入的请求函数，形状对齐 `lib/api` 的 `api` 的 POST 用法。 */
export type CandidateRequest = (
  path: string,
  init: { method: "POST"; json: Record<string, unknown> },
) => Promise<unknown>;

/** 批量采用写进选中依据的来源标记；与连续性面板的 `page_visual_gate_confirmation` 区分开。 */
const BATCH_ADOPT_REASON = "candidate_strip_batch_adopt";
/** 人工批准写进门禁决定的理由（路由要求非空，留痕用）。 */
const MANUAL_APPROVE_REASON = "candidate_strip_manual_keyframe_approval";

/**
 * 逐个调用既有 `media-candidates/:id/select`（带严格 `confirmed`）采用候选。
 *
 * 顺序执行：选中会取消同目标的其它选中，并发会让乐观并发守卫互相打架。单个失败不中断后面的，
 * 失败项连同错误一起返回，由调用方汇总提示。
 */
export async function adoptCandidatesSequentially(
  request: CandidateRequest,
  projectId: string,
  candidateIds: string[],
): Promise<{ adopted: string[]; failed: { id: string; error: unknown }[] }> {
  const adopted: string[] = [];
  const failed: { id: string; error: unknown }[] = [];
  for (const id of candidateIds) {
    try {
      await request(`/api/projects/${projectId}/media-candidates/${id}/select`, {
        method: "POST",
        json: { confirmed: true, actor: "user", reason: BATCH_ADOPT_REASON },
      });
      adopted.push(id);
    } catch (error) {
      failed.push({ id, error });
    }
  }
  return { adopted, failed };
}

/** 人工批准一个候选的视觉门禁（只记决定，不选中候选）：POST `gate-decision`。 */
export async function approveCandidateGate(
  request: CandidateRequest,
  projectId: string,
  candidateId: string,
): Promise<unknown> {
  return request(`/api/projects/${projectId}/media-candidates/${candidateId}/gate-decision`, {
    method: "POST",
    json: { decision: "approve", reason: MANUAL_APPROVE_REASON },
  });
}

/**
 * 视频批量提交的失败里，把「缺已批准关键帧」（服务端码 `reference_capacity_insufficient`：轨道参考装不进
 * 载体）单独拎出来，页面据此给一条带跳转的提示，不再逐轨显示原始码（F-109）。
 * 按 `targetId`（缺省取 `id`）去重并保序；其余失败原样返回。
 */
export function splitMissingKeyframeFailures<
  F extends {
    id?: string;
    targetId?: string;
    trackId?: string;
    code?: string;
    error?: string;
    message?: string;
  },
>(failures: readonly F[]): { missingKeyframeTrackIds: string[]; otherFailures: F[] } {
  const missingKeyframeTrackIds: string[] = [];
  const otherFailures: F[] = [];
  for (const failure of failures) {
    const raw = `${failure.code ?? ""} ${failure.error ?? ""} ${failure.message ?? ""}`;
    const trackId = failure.targetId ?? failure.trackId ?? failure.id;
    if (
      trackId &&
      /reference_capacity_insufficient|video_track_(?:first_frame|keyframes)_missing|video_keyframe_approval_required/.test(
        raw,
      )
    ) {
      if (!missingKeyframeTrackIds.includes(trackId)) missingKeyframeTrackIds.push(trackId);
    } else {
      otherFailures.push(failure);
    }
  }
  return { missingKeyframeTrackIds, otherFailures };
}
