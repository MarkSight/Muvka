"use client";

/**
 * 单集修订历史面板：快照列表（游标分页）、与当前状态的字段级 diff、打保存点与整集恢复。
 *
 * 数据通道：`GET` / `POST /api/projects/:projectId/episodes/:episodeId/revisions`。query key 由
 * `episode-revisions`、projectId、episodeId、cursor、selected 五段组成（`compareTo` 取自 `selected`），
 * 失效统一用前三段前缀并只重取活动查询。
 * 状态：加载中 / 加载失败（一行固定文案）/ 列表为空（空页只留分页按钮）；恢复失败显示固定文案。
 * 只读性：历史只读——「恢复」也是把旧载荷写成新修订，修订号只增不减，界面从不改写快照正文。
 * 时间：`createdAt` 是 epoch 毫秒，渲染时按本地时区格式化。
 * 边界：快照轮转与保留由服务端负责（自动快照上限见 `retention.automaticLimit`，命名保存点不参与）；
 * 文案与恢复前的确认对话框由宿主页面经 `labels` / `onConfirmRestore` 注入。
 */

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

/** 面板全部可见文案；由宿主页面注入，组件不内置文案。 */
export type EpisodeRevisionHistoryLabels = {
  title: string;
  /** `automaticLimit` 是自动快照的保留条数上限，命名保存点不计入。 */
  retention(automaticLimit: number): string;
  savePointName: string;
  createSavePoint: string;
  loading: string;
  loadFailed: string;
  /** `version` 是快照版本号，用于给没有备注的自动快照起标题。 */
  automaticSnapshot(version: number): string;
  restore: string;
  /** `changed` 是可对比的变更条数，`opaque` 是需人工对比的字段数。 */
  diffSummary(changed: number, opaque: number): string;
  restoreFailed: string;
  nextPage: string;
  previousPage: string;
};
/**
 * 列表一行快照。`version` 是快照自己的版本号（自动快照的默认标题用它），`createdAt` 是 epoch 毫秒；
 * `note` 为空即自动快照，`named` 由服务端按 `note` 非空算出——命名保存点不参与轮转。
 */
type Row = { id: string; version: number; note: string; createdAt: number; named: boolean };
/** 与当前状态的字段级差异；`opaque` 是引擎解释不了、需人工对比的字段名。 */
type Diff = {
  added: unknown[];
  removed: unknown[];
  modified: unknown[];
  reordered: unknown[];
  referenceChanged: unknown[];
  opaque: string[];
};
/** GET 的响应；`version` 是当前修订号（不是某条快照的）。 */
type History = {
  version: number;
  /** 当前页的快照行，服务端已剥掉正文。 */
  revisions: Row[];
  /** 没带 `compareTo` 时为 null。 */
  diff: Diff | null;
  retention: { automaticLimit: number };
  /** 下一页游标（上一页最后一行的 id）；null = 到底了。 */
  nextCursor: string | null;
};

/**
 * 渲染修订历史面板。
 *
 * `onConfirmRestore` 返回假值时不发恢复请求（确认对话框由宿主提供）；确认后固定带
 * `confirmDestructive: true`，服务端要求字面量 true 才执行。保存点与恢复都以当前 `version` 作为
 * `expectedVersion` 做乐观并发，版本过期由服务端返回 409，界面只显示失败文案。
 */
export function EpisodeRevisionHistory({
  projectId,
  episodeId,
  labels,
  onConfirmRestore,
}: {
  projectId: string;
  episodeId: string;
  labels: EpisodeRevisionHistoryLabels;
  onConfirmRestore(row: Row): boolean | Promise<boolean>;
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const baseKey = ["episode-revisions", projectId, episodeId] as const;
  // 游标与对比目标都进 query key：翻页或换对比对象直接换缓存条目，不必手写失效逻辑
  const queryKey = [...baseKey, cursor, selected] as const;
  const query = new URLSearchParams();
  if (cursor) query.set("cursor", cursor);
  if (selected) query.set("compareTo", selected);
  const history = useQuery({
    queryKey,
    queryFn: () =>
      api<History>(
        `/api/projects/${projectId}/episodes/${episodeId}/revisions?${query.toString()}`,
      ),
  });
  // 只失效本集前缀下的活动查询，不动其他剧集的缓存
  const refresh = () => client.invalidateQueries({ queryKey: baseKey, refetchType: "active" });
  const save = useMutation({
    // 保存点：note 非空（服务端 trim 后要求 1..200 字），expectedVersion 是当前修订号
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/revisions`, {
        method: "POST",
        json: { action: "save_point", expectedVersion: history.data?.version ?? 0, note },
      }),
    onSuccess: async () => {
      setNote("");
      await refresh();
    },
  });
  const restore = useMutation({
    // 恢复：调用方已确认过；confirmDestructive 必须是字面量 true，服务端只认这个形状
    mutationFn: (snapshotId: string) =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/revisions`, {
        method: "POST",
        json: {
          action: "restore",
          snapshotId,
          expectedVersion: history.data?.version ?? 0,
          confirmDestructive: true,
        },
      }),
    onSuccess: refresh,
  });
  const diff = history.data?.diff;
  // 变更总数只统计可对比的五类；opaque 另作为「需人工对比」的字段数交给文案
  const changed = diff
    ? diff.added.length +
      diff.removed.length +
      diff.modified.length +
      diff.reordered.length +
      diff.referenceChanged.length
    : 0;

  return (
    <section className="space-y-3 rounded-xl border border-line bg-panel p-4">
      <header>
        <h2 className="text-14 font-medium text-fg-heading">{labels.title}</h2>
        {history.data ? (
          <p className="text-12 text-fg-muted">
            {labels.retention(history.data.retention.automaticLimit)}
          </p>
        ) : null}
      </header>
      <div className="flex gap-2">
        <input
          aria-label={labels.savePointName}
          className="input min-w-0 flex-1"
          maxLength={200}
          onChange={(event) => setNote(event.target.value)}
          placeholder={labels.savePointName}
          value={note}
        />
        <button
          className="btn btn-secondary"
          disabled={!note.trim() || save.isPending}
          onClick={() => save.mutate()}
          type="button"
        >
          {labels.createSavePoint}
        </button>
      </div>
      {history.isLoading ? <p className="text-14 text-fg-muted">{labels.loading}</p> : null}
      {history.error ? <p className="text-14 text-status-danger-fg">{labels.loadFailed}</p> : null}
      <ol className="space-y-2">
        {history.data?.revisions.map((row) => (
          <li className="rounded-lg border border-line p-2" key={row.id}>
            <div className="flex items-center justify-between gap-2">
              <button
                className="text-left text-14 text-fg"
                onClick={() => setSelected(row.id)}
                type="button"
              >
                {row.note || labels.automaticSnapshot(row.version)} ·{" "}
                {new Date(row.createdAt).toLocaleString()}
              </button>
              <button
                className="btn-outline btn-xs text-status-warning-fg"
                disabled={restore.isPending}
                onClick={async () => {
                  if (await onConfirmRestore(row)) restore.mutate(row.id);
                }}
                type="button"
              >
                {labels.restore}
              </button>
            </div>
          </li>
        ))}
      </ol>
      <div className="flex justify-between">
        {/* 后退用栈里上一个游标；前进时把当前游标压栈，接口因此不必提供「上一页」游标 */}
        <button
          className="btn-outline btn-xs"
          disabled={previous.length === 0}
          onClick={() => {
            const stack = previous.slice();
            setSelected(null);
            setCursor(stack.pop() ?? null);
            setPrevious(stack);
          }}
          type="button"
        >
          {labels.previousPage}
        </button>
        <button
          className="btn-outline btn-xs"
          disabled={!history.data?.nextCursor}
          onClick={() => {
            setSelected(null);
            setPrevious((stack) => [...stack, cursor]);
            setCursor(history.data?.nextCursor ?? null);
          }}
          type="button"
        >
          {labels.nextPage}
        </button>
      </div>
      {selected && diff ? (
        <p className="text-12 text-fg-muted">{labels.diffSummary(changed, diff.opaque.length)}</p>
      ) : null}
      {restore.error ? (
        <p className="text-14 text-status-danger-fg">{labels.restoreFailed}</p>
      ) : null}
    </section>
  );
}
