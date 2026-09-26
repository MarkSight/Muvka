/**
 * 项目记忆面板：会话归档检索 + 上下文钉（pin）管理，挂在「设置 → 记忆」里。
 *
 * 数据通道：两个只读 query 与三个 mutation 全部打 `/api/projects/<项目 id>/agent-memory`
 * （`resource=archive` / `resource=pins`），不碰转写内容、不回填下一轮上下文。
 * 边界：本组件不是 i18n owner，文案由嵌入方通过 `CONTEXT_RECALL_CONTROLS_I18N_KEYS` 注入；
 * 归档正文的生成与元数据维护在 `lib/server/agentArchive.ts`。
 * 渲染状态：loading、empty、error、permission_denied（`unauthorized`/`forbidden` 单独提示）；
 * 归档区还有「已分页但本页为空」的常态。
 * 不变量：归档条目不可读是正常结果（`availability: "unavailable"` 加原因码），不是错误；
 * 列表只在「非加载中且无错误」时渲染，避免错误提示下面还挂着过期条目。
 */
"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

/**
 * 组件用到的字典键名，交给嵌入方（设置 → 记忆）映射成实际文案。
 *
 * 把这份映射留在接线边界，是为了不出现第二个字典 owner，也让「项目记忆」与「归档内容」
 * 在文案上能分开。
 */
export const CONTEXT_RECALL_CONTROLS_I18N_KEYS = {
  projectMemory: "agentMemoryProjectMemory",
  archivedConversation: "agentMemoryArchivedConversation",
  searchArchive: "agentMemorySearchArchive",
  searchArchivePlaceholder: "agentMemorySearchArchivePlaceholder",
  archiveResults: "agentMemoryArchiveResults",
  readArchive: "agentMemoryReadArchive",
  archiveUnavailable: "agentMemoryArchiveUnavailable",
  archiveMetadataUnavailable: "agentMemoryArchiveMetadataUnavailable",
  archiveFileUnavailable: "agentMemoryArchiveFileUnavailable",
  archiveLegacyUnavailable: "agentMemoryArchiveLegacyUnavailable",
  archiveSessionUnavailable: "agentMemoryArchiveSessionUnavailable",
  pinnedMessages: "agentMemoryPinnedMessages",
  unpinMessage: "agentMemoryUnpinMessage",
  pinUnavailable: "agentMemoryPinUnavailable",
  deletePin: "agentMemoryDeletePin",
  deletePinConfirm: "agentMemoryDeletePinConfirm",
  recallContext: "agentMemoryRecallContext",
  recallTruncated: "agentMemoryRecallTruncated",
  recallUnavailable: "agentMemoryRecallUnavailable",
  recallTruncatedCount: "agentMemoryRecallTruncatedCount",
  recallUnavailableCount: "agentMemoryRecallUnavailableCount",
} as const;

/** 嵌入方要提供的文案集合；字段与 {@link CONTEXT_RECALL_CONTROLS_I18N_KEYS} 的键一一对应。 */
export interface ContextRecallControlsLabels {
  projectMemory: string;
  archivedConversation: string;
  searchArchive: string;
  searchArchivePlaceholder: string;
  archiveResults: string;
  readArchive: string;
  archiveUnavailable: string;
  archiveMetadataUnavailable: string;
  archiveFileUnavailable: string;
  archiveLegacyUnavailable: string;
  archiveSessionUnavailable: string;
  pinnedMessages: string;
  unpinMessage: string;
  pinUnavailable: string;
  deletePin: string;
  deletePinConfirm: string;
  recallContext: string;
  recallTruncated: string;
  recallUnavailable: string;
  recallTruncatedCount: string;
  recallUnavailableCount: string;
  loading: string;
  empty: string;
  error: string;
  permissionDenied: string;
  previousPage: string;
  nextPage: string;
  updatePin: string;
}

/**
 * 归档 chunk 不可读的原因码；由服务端探测给出，只影响提示文案，不影响列表是否展示。
 */
type ArchiveUnavailableReason =
  | "metadata_missing"
  | "invalid_reference"
  | "project_mismatch"
  | "file_missing"
  | "not_a_file"
  | "file_too_large"
  | "legacy_format"
  | "session_unavailable";

interface ArchiveChunk {
  /** 归档条目的稳定标识，形如 `<会话 id>:<chunk 下标>`。 */
  chunkId: string;
  /** chunk 在会话分段数组里的下标。 */
  chunkIndex: number;
  sessionId: string;
  /** 会话标题，服务端已做本地路径脱敏。 */
  sessionTitle: string;
  /** chunk 主题文本，元数据缺失时是空串（不是 null）。 */
  topics: string;
  /** 归档时间，Unix 毫秒；元数据缺失时退回会话的更新时间。 */
  createdAt: number;
  /** `unavailable` 只表示文件此刻读不到，条目本身仍然有效。 */
  availability: "available" | "unavailable";
  unavailableReason?: ArchiveUnavailableReason;
  /** 搜索视图下的命中片段；列表视图一般没有。 */
  snippet?: string;
}

interface ArchivePage {
  items: ArchiveChunk[];
  /** 本页起始偏移，单位条。 */
  offset: number;
  /** 本页请求的条数上限，翻页步长就是它。 */
  limit: number;
  total: number;
  hasMore: boolean;
  /** 下一页偏移；null 表示没有下一页（也可能是服务端没给）。 */
  nextOffset: number | null;
}

interface ArchiveRead {
  sessionId: string;
  chunkIndex: number;
  availability: "available" | "unavailable";
  unavailableReason?: ArchiveUnavailableReason;
  /** 正文，仅在 `available` 时有值。 */
  content?: string;
  /** 正文超过服务端上限被截断；界面上没有额外提示，按已读全文展示。 */
  truncated?: boolean;
}

interface ContextPin {
  id: string;
  messageId: string;
  /** false 表示钉还在但已停用，不进下一轮的召回集合。 */
  enabled: boolean;
  /** 召回时的排序权重，从 0 起，越小越靠前。 */
  order: number;
  message: { state: "available"; content: string } | { state: "unavailable" };
}

interface Page<T> {
  items: T[];
}

/** 本轮召回被截断/不可用的条数，用于在面板上给出提示。 */
export interface RecallCounts {
  truncatedCount: number;
  unavailableCount: number;
}

/**
 * 带稳定错误码的请求失败；`code` 直接来自响应体的 `error` 字段（如 `unauthorized`、`version_conflict`）。
 *
 * 这类面板不复用 `lib/api` 的 `api()`，就是因为要把错误码（必要时还有 `details`）留成字段，
 * 而不是埋在 message 里。
 */
class ContextRecallRequestError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * 打一次 agent-memory 请求并解出 JSON。
 *
 * 非 2xx 时抛 {@link ContextRecallRequestError}，code 取响应体的 `error`，缺失时用 `request_failed`。
 * 调用方据此区分「没权限」和一般失败；网络层异常原样抛出。
 */
async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const response = await fetch(path, {
    ...rest,
    headers: { "Content-Type": "application/json", ...rest.headers },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const data = (await response.json()) as { error?: string } & T;
  if (!response.ok) throw new ContextRecallRequestError(data.error ?? "request_failed");
  return data;
}

/** 权限类错误单独提示：这不是数据问题，重试也没用。 */
function isPermissionDenied(error: unknown): boolean {
  return (
    error instanceof ContextRecallRequestError && ["unauthorized", "forbidden"].includes(error.code)
  );
}

/**
 * 把不可读原因码折成一条文案。
 *
 * 多种原因共用「文件不可读」这句话：对用户来说它们没有可行动的区别。未知原因码走默认文案，
 * 因此服务端新增原因码不会渲染出空字符串。
 */
function unavailableLabel(labels: ContextRecallControlsLabels, reason?: ArchiveUnavailableReason) {
  switch (reason) {
    case "metadata_missing":
      return labels.archiveMetadataUnavailable;
    case "file_missing":
    case "not_a_file":
    case "file_too_large":
    case "invalid_reference":
    case "project_mismatch":
      return labels.archiveFileUnavailable;
    case "legacy_format":
      return labels.archiveLegacyUnavailable;
    case "session_unavailable":
      return labels.archiveSessionUnavailable;
    default:
      return labels.archiveUnavailable;
  }
}

/**
 * 统一的 loading / permission_denied / error / empty 提示块，四个状态都满足时返回 null。
 *
 * 判定顺序固定：加载中优先于错误（避免先闪一下错误），权限错误优先于一般错误，错误优先于空态。
 */
function RequestState({
  loading,
  error,
  empty,
  labels,
}: {
  loading: boolean;
  error: unknown;
  empty: boolean;
  labels: ContextRecallControlsLabels;
}) {
  if (loading) {
    return (
      <div className="panel flex items-center gap-2 p-3 text-sm text-zinc-400">
        <Loader2 size={14} className="animate-spin" />
        {labels.loading}
      </div>
    );
  }
  if (isPermissionDenied(error)) {
    return (
      <div className="panel p-3 text-sm text-status-warning-fg">{labels.permissionDenied}</div>
    );
  }
  if (error) return <div className="panel p-3 text-sm text-status-danger-fg">{labels.error}</div>;
  if (empty) return <div className="panel p-3 text-sm text-zinc-400">{labels.empty}</div>;
  return null;
}

/**
 * 项目范围内的记忆控制面板，只调 agent-memory 接口；转写接线、轮次上下文组装与归档存储都不归它。
 *
 * `sessionId` 决定钉的可见范围（钉挂在消息上，必须给具体会话）；`recall` 由嵌入方传入本轮召回统计，
 * 缺省时不显示统计块。
 */
export function ContextRecallControls({
  projectId,
  sessionId,
  labels,
  recall,
}: {
  projectId: string;
  sessionId: string;
  labels: ContextRecallControlsLabels;
  recall?: RecallCounts;
}) {
  const queryClient = useQueryClient();
  // 删除钉走应用内覆盖式确认（destructive），不用浏览器原生 confirm；文案仍由嵌入方注入。
  const { confirm, dialog } = useConfirm();
  const [draftQuery, setDraftQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [archiveOffset, setArchiveOffset] = useState(0);
  const [read, setRead] = useState<ArchiveRead | null>(null);
  /** 排序权重输入的本地草稿，按钉 id 记；失焦或回车才提交，避免每敲一个键就发一次 PATCH。 */
  const [orderDrafts, setOrderDrafts] = useState<Record<string, string>>({});
  const memoryPath = `/api/projects/${projectId}/agent-memory`;
  // 归档键带查询词与偏移：不同页与不同搜索词各自成缓存，翻回来不用重取。
  const archiveKey = ["agent-memory-archive", projectId, appliedQuery, archiveOffset] as const;
  const pinsKey = ["agent-memory-pins", projectId, sessionId] as const;
  const archive = useQuery({
    queryKey: archiveKey,
    queryFn: async () => {
      const params = new URLSearchParams({ resource: "archive", offset: String(archiveOffset) });
      if (appliedQuery) {
        params.set("view", "search");
        params.set("query", appliedQuery);
      }
      return request<{ archive: ArchivePage }>(`${memoryPath}?${params.toString()}`).then(
        (response) => response.archive,
      );
    },
  });
  const pins = useQuery({
    queryKey: pinsKey,
    queryFn: async () =>
      request<{ pins: Page<ContextPin> }>(
        `${memoryPath}?resource=pins&sessionId=${encodeURIComponent(sessionId)}&limit=100`,
      ).then((response) => response.pins),
  });
  const invalidatePins = () => queryClient.invalidateQueries({ queryKey: pinsKey });
  const pinUpdate = useMutation({
    mutationFn: (input: { pinId: string; enabled?: boolean; order?: number }) =>
      request(memoryPath, { method: "PATCH", json: { action: "pin_update", ...input } }),
    onSuccess: invalidatePins,
  });
  /** 丢弃某条钉的排序草稿，让输入框回到已提交值。 */
  function clearOrderDraft(pinId: string) {
    setOrderDrafts((prev) => {
      if (!(pinId in prev)) return prev;
      const next = { ...prev };
      delete next[pinId];
      return next;
    });
  }
  /**
   * 提交排序草稿：与当前值不同且是合法非负整数才发 PATCH，否则丢弃草稿视为取消。
   * 空串视为「未改动」（number 输入框清空与中间非法态都报空串），不发请求；
   * 提交落定后才清草稿，pending 期间输入框保持禁用并显示用户输入的值。
   */
  function commitOrderDraft(pinId: string, committedOrder: number) {
    const draft = orderDrafts[pinId];
    if (draft === undefined) return;
    const order = Number(draft);
    if (
      draft.trim() !== "" &&
      draft !== String(committedOrder) &&
      Number.isInteger(order) &&
      order >= 0
    ) {
      pinUpdate.mutate({ pinId, order }, { onSettled: () => clearOrderDraft(pinId) });
      return;
    }
    clearOrderDraft(pinId);
  }
  const pinDelete = useMutation({
    mutationFn: (pinId: string) =>
      request(memoryPath, { method: "DELETE", json: { resource: "pin", pinId } }),
    onSuccess: invalidatePins,
  });
  const readArchive = useMutation({
    mutationFn: (input: Pick<ArchiveChunk, "sessionId" | "chunkIndex">) =>
      request<{ chunk: ArchiveRead }>(
        `${memoryPath}?resource=archive&view=read&sessionId=${encodeURIComponent(input.sessionId)}&chunkIndex=${input.chunkIndex}`,
      ).then((response) => response.chunk),
    onSuccess: setRead,
  });
  const archiveError = archive.error ?? readArchive.error;
  const pinsError = pins.error ?? pinUpdate.error ?? pinDelete.error;
  // 加载中或有错误都不渲染列表/分页，避免在错误提示下继续显示旧一页。
  const archiveBlocked = archive.isLoading || readArchive.isPending || Boolean(archiveError);
  const pinsBlocked = pins.isLoading || Boolean(pinsError);

  return (
    <section className="space-y-5" aria-label={labels.projectMemory}>
      <div className="space-y-3">
        <h2 className="text-sm font-medium text-white">{labels.projectMemory}</h2>
        <section className="space-y-3" aria-label={labels.pinnedMessages}>
          <h3 className="text-sm font-medium text-zinc-200">{labels.pinnedMessages}</h3>
          <RequestState
            loading={pins.isLoading}
            error={pinsError}
            empty={!pinsBlocked && (pins.data?.items.length ?? 0) === 0}
            labels={labels}
          />
          {!pinsBlocked
            ? pins.data?.items.map((pin) => (
                <article key={pin.id} className="rounded-xl border border-edge bg-panel/60 p-3">
                  {pin.message.state === "available" ? (
                    <p className="whitespace-pre-wrap text-sm text-zinc-300">
                      {pin.message.content}
                    </p>
                  ) : (
                    <p className="text-sm text-status-warning-fg">{labels.pinUnavailable}</p>
                  )}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={pinUpdate.isPending}
                      onClick={() => pinUpdate.mutate({ pinId: pin.id, enabled: !pin.enabled })}
                    >
                      {labels.updatePin}
                    </button>
                    <input
                      className="input w-20 text-xs"
                      type="number"
                      min={0}
                      value={orderDrafts[pin.id] ?? String(pin.order)}
                      aria-label={labels.updatePin}
                      disabled={pinUpdate.isPending}
                      onChange={(event) =>
                        setOrderDrafts((prev) => ({ ...prev, [pin.id]: event.target.value }))
                      }
                      onBlur={() => commitOrderDraft(pin.id, pin.order)}
                      onKeyDown={(event) => {
                        // 回车与失焦同一个提交口径：blur 触发 commit，避免两处逻辑漂移。
                        if (event.key === "Enter") {
                          event.preventDefault();
                          event.currentTarget.blur();
                        }
                      }}
                    />
                    {pin.enabled ? (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        disabled={pinUpdate.isPending}
                        onClick={() => pinUpdate.mutate({ pinId: pin.id, enabled: false })}
                      >
                        {labels.unpinMessage}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn-ghost btn-xs text-status-danger-fg"
                      disabled={pinDelete.isPending}
                      onClick={() => {
                        void confirm({ message: labels.deletePinConfirm, destructive: true }).then(
                          (ok) => {
                            if (ok) pinDelete.mutate(pin.id);
                          },
                        );
                      }}
                    >
                      {labels.deletePin}
                    </button>
                  </div>
                </article>
              ))
            : null}
        </section>
        {recall ? (
          <section className="panel space-y-2 p-3" aria-label={labels.recallContext}>
            <h3 className="text-sm font-medium text-zinc-200">{labels.recallContext}</h3>
            {recall.truncatedCount > 0 ? (
              <p className="text-sm text-status-warning-fg">
                {labels.recallTruncated} {labels.recallTruncatedCount}: {recall.truncatedCount}
              </p>
            ) : null}
            {recall.unavailableCount > 0 ? (
              <p className="text-sm text-status-warning-fg">
                {labels.recallUnavailable} {labels.recallUnavailableCount}:{" "}
                {recall.unavailableCount}
              </p>
            ) : null}
          </section>
        ) : null}
      </div>

      <section className="space-y-3" aria-label={labels.archivedConversation}>
        <h2 className="text-sm font-medium text-white">{labels.archivedConversation}</h2>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            // 应用搜索词时回到第一页并丢掉已读正文，否则会停在旧结果的第二页。
            setAppliedQuery(draftQuery.trim());
            setArchiveOffset(0);
            setRead(null);
          }}
        >
          <input
            className="input min-w-0 flex-1"
            value={draftQuery}
            placeholder={labels.searchArchivePlaceholder}
            aria-label={labels.searchArchive}
            onChange={(event) => setDraftQuery(event.target.value)}
          />
          <button type="submit" className="btn btn-xs">
            {labels.searchArchive}
          </button>
        </form>
        <h3 className="text-sm font-medium text-zinc-200">{labels.archiveResults}</h3>
        <RequestState
          loading={archive.isLoading || readArchive.isPending}
          error={archiveError}
          empty={!archiveBlocked && (archive.data?.items.length ?? 0) === 0}
          labels={labels}
        />
        {!archiveBlocked
          ? archive.data?.items.map((chunk) => (
              <article
                key={chunk.chunkId}
                className="rounded-xl border border-edge bg-panel/60 p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-zinc-200">{chunk.sessionTitle}</p>
                    {chunk.topics ? <p className="text-xs text-zinc-500">{chunk.topics}</p> : null}
                    {chunk.snippet ? (
                      <p className="mt-2 whitespace-pre-wrap text-sm text-zinc-300">
                        {chunk.snippet}
                      </p>
                    ) : null}
                  </div>
                  {chunk.availability === "available" ? (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={readArchive.isPending}
                      onClick={() => readArchive.mutate(chunk)}
                    >
                      {labels.readArchive}
                    </button>
                  ) : null}
                </div>
                {chunk.availability === "unavailable" ? (
                  <p className="mt-2 text-sm text-status-warning-fg">
                    {unavailableLabel(labels, chunk.unavailableReason)}
                  </p>
                ) : null}
              </article>
            ))
          : null}
        {!archiveBlocked && !readArchive.error && read ? (
          <article className="panel space-y-2 p-3">
            {read.availability === "available" ? (
              <p className="whitespace-pre-wrap text-sm text-zinc-300">{read.content}</p>
            ) : (
              <p className="text-sm text-status-warning-fg">
                {unavailableLabel(labels, read.unavailableReason)}
              </p>
            )}
          </article>
        ) : null}
        {!archiveBlocked && archive.data ? (
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={archive.data.offset === 0}
              onClick={() => {
                setRead(null);
                // 往回翻用当前偏移减一页步长，夹在 0 以上；服务端不提供上一页偏移。
                setArchiveOffset(Math.max(0, archive.data.offset - archive.data.limit));
              }}
            >
              {labels.previousPage}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={!archive.data.hasMore || archive.data.nextOffset === null}
              onClick={() => {
                setRead(null);
                setArchiveOffset(archive.data.nextOffset ?? archive.data.offset);
              }}
            >
              {labels.nextPage}
            </button>
          </div>
        ) : null}
      </section>
      {dialog}
    </section>
  );
}
