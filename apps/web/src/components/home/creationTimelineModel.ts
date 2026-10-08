/**
 * 时间线的纯聚合层：扁平的请求行 + 输出行 → 每个请求一个视图模型。
 *
 * 映射：`TimelineRequestRow` / `TimelineOutputRow`（服务端摘要行）→ `TimelineRequestView`，
 * 其中 `outputs` 按 `ordinal` 升序、同序按 id 升序，重复 id 只保留第一条（游标页 join 可能
 * 重复）；`succeeded` / `failed` 是 `outputs` 的再分组。
 * 排序：请求按 `createdAt` 降序、同值按 id 降序（D-011/C-003）；`isPartial` 在请求状态为
 * `partially_succeeded`，或同时存在成功与失败候选时为真（D-006：局部失败保留成功候选）。
 * 降级：未知的请求/候选状态在 `timelineStateKey` / `timelineCandidateStateKey` 里回退成原始
 * 字符串，界面显示原值而不是空白；失败候选不给动作并返回原因 key（不对失败动作假装可用）。
 * 动作门控见 `nextActionsForOutput`：download/archive 要有落库的媒体版本，variant/extend/
 * use_reference 要 ready，失败候选只留 regenerate（重跑冻结配方）与 delete。
 * 行只是投影，恢复真相仍是数据库（D-025）。
 *
 * 纯函数、不引 React、不取数：`CreationTimeline` 只渲染，`CreationHomeShell` 是唯一取数方
 * （D-012）。
 */

/** 组件需要的 `generation_requests` 摘要行字段。 */
export interface TimelineRequestRow {
  id: string;
  /** 请求状态机取值，映射见 `timelineStateKey`。 */
  state: string;
  /** 创建时间，Unix 毫秒（UTC）。 */
  createdAt: number;
  modality: string;
  /** 提交时冻结的 prompt 快照，不随草稿变化。 */
  promptText: string;
  /** D-006 血缘：本请求派生自哪个请求。 */
  parentRequestId?: string | null;
  /** D-006 血缘操作：variant / extend / regenerate 等。 */
  operation?: string | null;
  /**
   * 配方里冻结的请求画幅（2026-09-25）；"adaptive" 视频或历史行为 null。
   * 可选，这样只构造裸行的既有测试夹具仍能通过类型检查。
   */
  aspect?: string | null;
}

/** 组件需要的 `generation_request_outputs` 行字段。 */
export interface TimelineOutputRow {
  id: string;
  requestId: string;
  /** 同一请求内的候选序号，从 0 开始；卡片排序与文案序号都取它。 */
  ordinal: number;
  /** 候选状态机取值，映射见 `timelineCandidateStateKey`。 */
  state: string;
  hasNativeAudio?: boolean;
  lateResult?: boolean;
  mediaVersionId?: string | null;
  errorReason?: string | null;
  /** 从媒体版本 join 来的技术元数据，供卡片展示；宽高单位为 px。 */
  width?: number | null;
  height?: number | null;
  /** 时长，单位毫秒；未生成完或音频缺失时为 null。 */
  durationMs?: number | null;
  mediaKind?: string | null;
}

/** 已带分组输出的请求行（由父级装配）。 */
export interface TimelineRequestWithOutputs extends TimelineRequestRow {
  outputs: readonly TimelineOutputRow[];
}

/** 需要单独渲染的候选状态机取值（D-025）。 */
export type TimelineCandidateState =
  | "placeholder"
  | "materializing"
  | "ready"
  | "failed"
  | "quarantined"
  | "deleted";

/** 下一步动作种类（D-002 #7），每种都有自己的能力门控。 */
export type TimelineActionKind =
  | "download"
  | "use_reference"
  | "variant"
  | "extend"
  | "regenerate"
  | "archive"
  | "delete";

/** 一个动作的门控结果：不可用时 `disabledReasonKey` 给出可解释的 i18n key。 */
export interface TimelineAction {
  kind: TimelineActionKind;
  enabled: boolean;
  /** 说明动作为何不可用的 i18n key（D-013 可解释）。 */
  disabledReasonKey: string | null;
}

/** 单个候选输出的视图模型：技术元数据 + 动作门控结果。 */
export interface TimelineOutputView {
  id: string;
  requestId: string;
  ordinal: number;
  /** 候选状态；未知状态原样透传，卡片会显示原始字符串。 */
  state: TimelineCandidateState | (string & {});
  hasNativeAudio: boolean;
  lateResult: boolean;
  mediaVersionId: string | null;
  errorReason: string | null;
  actions: TimelineAction[];
  /** 宽高单位 px，缺失为 null。 */
  width: number | null;
  height: number | null;
  /** 时长单位毫秒，缺失为 null。 */
  durationMs: number | null;
  mediaKind: string | null;
}

/** 单个请求的视图模型：请求元数据 + 排序后的输出与成功/失败分组。 */
export interface TimelineRequestView {
  id: string;
  state: string;
  /** 创建时间，Unix 毫秒（UTC）。 */
  createdAt: number;
  modality: string;
  promptText: string;
  parentRequestId: string | null;
  operation: string | null;
  /** 配方里冻结的请求画幅（2026-09-25）；"adaptive" 视频或历史行为 null。 */
  aspect: string | null;
  outputs: TimelineOutputView[];
  /** D-006 局部失败：成功与失败两组并排展示。 */
  succeeded: TimelineOutputView[];
  failed: TimelineOutputView[];
  isPartial: boolean;
}

/** C-003：时间线首屏取最新 40 个请求，之后按游标翻页。 */
export const TIMELINE_REQUESTS_PAGE_SIZE = 40;

/** 终局失败态：这些候选不提供任何生成类动作。 */
function isFailedState(state: string): boolean {
  return state === "failed" || state === "quarantined" || state === "deleted";
}

/**
 * 单个输出的下一步动作门控（D-002 #7 / D-013）：失败候选不提供动作并解释原因
 * （不对失败动作假装可用）；download 需要有落库的媒体版本；构配方类动作只对 ready 候选开放。
 */
export function nextActionsForOutput(output: TimelineOutputRow): TimelineAction[] {
  const failed = isFailedState(output.state);
  const ready = output.state === "ready";
  const hasVersion = typeof output.mediaVersionId === "string" && output.mediaVersionId !== "";
  const failReason = "creationTimelineFailedNoActions";
  const needsVersion = "creationTimelineDownloadUnavailable";
  const needsReady = "creationTimelineNotReady";
  // 2026-09-25：delete 对有终局的候选都开放（ready、failed、quarantined）——只有还在
  // 生成中（还没有东西可删）和已删除的候选会关掉它；这与上面那些动作不同，
  // 失败/隔离的候选会彻底失去它们。
  const inProgress = output.state === "placeholder" || output.state === "materializing";
  const alreadyDeleted = output.state === "deleted";
  // download/archive 要有落库版本；构配方类动作要 ready；失败候选什么都不给，只解释原因。
  const versionActionReason = failed ? failReason : hasVersion ? null : needsVersion;
  const readyActionReason = failed ? failReason : !ready ? needsReady : null;
  const useReferenceReason = failed
    ? failReason
    : !ready
      ? needsReady
      : !hasVersion
        ? needsVersion
        : null;
  return [
    { kind: "download", enabled: !failed && hasVersion, disabledReasonKey: versionActionReason },
    {
      kind: "use_reference",
      enabled: !failed && ready && hasVersion,
      disabledReasonKey: useReferenceReason,
    },
    { kind: "variant", enabled: !failed && ready, disabledReasonKey: readyActionReason },
    { kind: "extend", enabled: !failed && ready, disabledReasonKey: readyActionReason },
    // 2026-09-24：失败的候选靠重跑冻结配方来重试（同一条 regenerate 血缘），
    // 卡片上把它显示成「重试」。
    {
      kind: "regenerate",
      enabled: failed ? output.state === "failed" : ready,
      disabledReasonKey: failed
        ? output.state === "failed"
          ? null
          : failReason
        : readyActionReason,
    },
    { kind: "archive", enabled: !failed && hasVersion, disabledReasonKey: versionActionReason },
    {
      kind: "delete",
      enabled: !inProgress && !alreadyDeleted,
      disabledReasonKey: alreadyDeleted
        ? "creationTimelineAlreadyDeleted"
        : inProgress
          ? needsReady
          : null,
    },
  ];
}

/**
 * 把输出行转成视图模型：缺省字段统一成 `false`/`null`，再算好动作门控。
 * `state` 原样透传，未知状态由渲染层回退显示。
 */
function toOutputView(output: TimelineOutputRow): TimelineOutputView {
  return {
    id: output.id,
    requestId: output.requestId,
    ordinal: output.ordinal,
    state: output.state,
    hasNativeAudio: output.hasNativeAudio === true,
    lateResult: output.lateResult === true,
    mediaVersionId: output.mediaVersionId ?? null,
    errorReason: output.errorReason ?? null,
    actions: nextActionsForOutput(output),
    width: output.width ?? null,
    height: output.height ?? null,
    durationMs: output.durationMs ?? null,
    mediaKind: output.mediaKind ?? null,
  };
}

/** 候选排序键：`ordinal` 升序，同序按 id 升序，保证渲染顺序稳定。 */
function byOrdinal(a: TimelineOutputRow, b: TimelineOutputRow): number {
  if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 组装单个请求的视图模型；重复输出按 id 去重，输出先排序再分组。 */
export function timelineRequestView(
  request: TimelineRequestRow,
  outputs: readonly TimelineOutputRow[],
): TimelineRequestView {
  const seen = new Set<string>();
  const unique = outputs.filter((output) => {
    // 删除墓碑保留在服务端供审计与 GC 使用，不是一个新的失败候选。
    if (output.state === "deleted") return false;
    if (seen.has(output.id)) return false;
    seen.add(output.id);
    return true;
  });
  const views = [...unique].sort(byOrdinal).map(toOutputView);
  const succeeded = views.filter((view) => !isFailedState(view.state));
  const failed = views.filter((view) => isFailedState(view.state));
  return {
    id: request.id,
    state: request.state,
    createdAt: request.createdAt,
    modality: request.modality,
    promptText: request.promptText,
    parentRequestId: request.parentRequestId ?? null,
    operation: request.operation ?? null,
    aspect: request.aspect ?? null,
    outputs: views,
    succeeded,
    failed,
    // D-006 局部失败：显式状态，或成功与失败混合。
    isPartial:
      request.state === "partially_succeeded" || (succeeded.length > 0 && failed.length > 0),
  };
}

/** D-011/C-003 展示顺序：新请求在前，`id` 倒序做兜底。 */
export function sortTimelineRequests<T extends TimelineRequestRow>(requests: readonly T[]): T[] {
  return [...requests].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

/**
 * 父级从扁平行装配视图模型的入口：请求行 + 输出行 → 最新的在前。
 * 按 `requestId` 分桶，避免对每个请求都扫一遍输出数组。
 */
export function aggregateTimeline(
  requests: readonly TimelineRequestRow[],
  outputs: readonly TimelineOutputRow[],
): TimelineRequestView[] {
  const byRequest = new Map<string, TimelineOutputRow[]>();
  for (const output of outputs) {
    const bucket = byRequest.get(output.requestId);
    if (bucket) bucket.push(output);
    else byRequest.set(output.requestId, [output]);
  }
  return sortTimelineRequests(requests).map((request) =>
    timelineRequestView(request, byRequest.get(request.id) ?? []),
  );
}

/**
 * 同一条流水线，给已经持有嵌套 `props.requests` 形状（请求自带 outputs）的父级用。
 */
export function timelineRequestViewModels(
  requests: readonly TimelineRequestWithOutputs[],
): TimelineRequestView[] {
  return sortTimelineRequests(requests).map((request) =>
    timelineRequestView(request, request.outputs),
  );
}

/**
 * 把一个游标页拼进累积列表，已存在的 id 丢弃（过期/竞态的页响应不会让卡片重复）。
 * 不修改入参数组。
 */
export function appendTimelinePage<T extends TimelineRequestRow>(
  current: readonly T[],
  page: readonly T[],
): T[] {
  const seen = new Set(current.map((item) => item.id));
  const merged: T[] = [...current];
  for (const item of page) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/** 拼出 `GET /api/creation/threads/[id]?requests=1` 的 URL（C-003）；threadId 会做 URL 编码。 */
export function timelineRequestsUrl(
  threadId: string,
  options: { cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  params.set("requests", "1");
  params.set("limit", String(options.limit ?? TIMELINE_REQUESTS_PAGE_SIZE));
  if (options.cursor) params.set("cursor", options.cursor);
  return `/api/creation/threads/${encodeURIComponent(threadId)}?${params.toString()}`;
}

/**
 * 把请求状态映射成 i18n key；未知状态回退成原始值，由调用方渲染，这样服务端新增状态
 * 时界面显示原值而不是空白。
 */
export function timelineStateKey(state: string): string {
  switch (state) {
    case "draft":
      return "creationTimelineStateDraft";
    case "accepted":
      return "creationTimelineStateAccepted";
    case "queued":
      return "creationTimelineStateQueued";
    case "running":
      return "creationTimelineStateRunning";
    case "partially_succeeded":
      return "creationTimelineStatePartial";
    case "succeeded":
      return "creationTimelineStateSucceeded";
    case "failed":
      return "creationTimelineStateFailed";
    case "cancelled":
      return "creationTimelineStateCancelled";
    default:
      return state;
  }
}

/** 仍在途的请求状态：shell 据此订阅生成流，流没连上时退回快速轮询。 */
const ACTIVE_REQUEST_STATES = new Set(["accepted", "queued", "running"]);

/**
 * 列表里是否还有在途请求（accepted/queued/running）。shell 用它决定是否订阅 SSE，
 * 以及 SSE 未连上时是否开启 2500ms 轮询兜底。
 */
export function hasActiveTimelineRequest(
  rows: readonly Pick<TimelineRequestRow, "state">[],
): boolean {
  return rows.some((row) => ACTIVE_REQUEST_STATES.has(row.state));
}

/** 把候选状态映射成 i18n key（未知状态同样回退成原始值）。 */
export function timelineCandidateStateKey(state: string): string {
  switch (state) {
    case "placeholder":
      return "creationTimelineCandidatePlaceholder";
    case "materializing":
      return "creationTimelineCandidateMaterializing";
    case "ready":
      return "creationTimelineCandidateReady";
    case "failed":
      return "creationTimelineCandidateFailed";
    case "quarantined":
      return "creationTimelineCandidateQuarantined";
    case "deleted":
      return "creationTimelineCandidateDeleted";
    default:
      return state;
  }
}
