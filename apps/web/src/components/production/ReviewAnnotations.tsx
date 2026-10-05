"use client";

/**
 * 评审批注面板：按目标（分镜 / 视频轨）列出批注、新建、在待处理与已解决之间翻转。
 *
 * 数据通道：`GET` / `POST` / `PATCH /api/projects/:projectId/review-annotations`；query key 由
 * `review-annotations`、projectId、targetKind、targetId 四段组成，且只在面板展开后才请求。
 * 状态：折叠时不发请求；展开后为 loading / 加载失败（点一下重试）/ 空列表 / 列表；写动作失败用固定文案。
 * 只读性：批注只增不改——面板能新建与翻转状态，从不改别人写的正文；失败提示统一用宿主注入的文案，
 * 不展示服务端原文。
 * 时间：`createdAt` 是 epoch 毫秒，渲染时按本地时区格式化；`snapshotVersion` 为 null 表示批注时没记版本，
 * 无法判断是否过期（不是「最新版本」）。
 * 边界：目标归属校验与项目隔离都在服务端；本组件不做权限判断。
 */

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, MessageSquare, RotateCcw } from "lucide-react";
import { useState } from "react";

/** 批注能挂的两种目标；取值域与 `reviewAnnotationCommands` 一致。 */
type TargetKind = "storyboard" | "video_track";
/** 一条批注；正文只读，状态只由 `open` 与 `resolved` 两态翻转。 */
interface Annotation {
  id: string;
  /** 批注正文；服务端上限 10000 字。 */
  body: string;
  /** `open` 待处理，`resolved` 已解决。 */
  status: "open" | "resolved";
  /** 处理人标识（用户 id 或 agent 标识）。 */
  actor: string;
  /** 批注时的目标版本号；null = 当时没记，不能据此判断是否过期。 */
  snapshotVersion: number | null;
  /** 创建时间，epoch 毫秒。 */
  createdAt: number;
}

/** 面板全部可见文案；由宿主页面注入。 */
export interface ReviewAnnotationLabels {
  title: string;
  loading: string;
  loadFailed: string;
  empty: string;
  placeholder: string;
  inputLabel: string;
  add: string;
  resolve: string;
  reopen: string;
  saveFailed: string;
  statusFailed: string;
}

/**
 * 渲染批注面板；折叠时不发请求，展开后才取列表。
 *
 * 新建前先 trim，空白正文不发请求；正文输入框的 10000 字上限与服务端
 * `REVIEW_ANNOTATION_BODY_MAX_LENGTH` 一致，超出由 `maxLength` 挡住。状态翻转只发
 * `annotationId` 与目标状态，正文不动。
 */
export function ReviewAnnotations(props: {
  projectId: string;
  targetKind: TargetKind;
  targetId: string;
  labels: ReviewAnnotationLabels;
}) {
  const { projectId, targetKind, targetId, labels } = props;
  const [expanded, setExpanded] = useState(false);
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const queryKey = ["review-annotations", projectId, targetKind, targetId] as const;
  const endpoint = `/api/projects/${projectId}/review-annotations`;
  // 折叠时不请求：批注是次要信息，展开才拉列表
  const query = useQuery({
    queryKey,
    enabled: expanded,
    queryFn: () =>
      api<{ annotations: Annotation[] }>(
        `${endpoint}?targetKind=${encodeURIComponent(targetKind)}&targetId=${encodeURIComponent(targetId)}`,
      ),
  });
  // 只失效本目标的批注列表，不动其他目标
  const refresh = () => queryClient.invalidateQueries({ queryKey, refetchType: "active" });
  const create = useMutation({
    mutationFn: (text: string) =>
      api(endpoint, { method: "POST", json: { targetKind, targetId, body: text } }),
    onSuccess: async () => {
      setBody("");
      setError(null);
      await refresh();
    },
    onError: () => setError(labels.saveFailed),
  });
  const changeStatus = useMutation({
    // 目标状态由调用方算好（open ↔ resolved），服务端对同状态重复调用是幂等的
    mutationFn: (input: { annotationId: string; status: Annotation["status"] }) =>
      api(endpoint, { method: "PATCH", json: input }),
    onSuccess: async () => {
      setError(null);
      await refresh();
    },
    onError: () => setError(labels.statusFailed),
  });
  const annotations = query.data?.annotations ?? [];

  return (
    <div className="border-t border-line/70 pt-2 text-12">
      <button
        type="button"
        className="btn-ghost btn-xs"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <MessageSquare size={12} /> {labels.title}
      </button>
      {expanded && (
        <div className="mt-2 space-y-2 rounded-lg border border-line/70 bg-surface/50 p-2">
          {query.isLoading ? (
            <p className="flex items-center gap-1 text-fg-subtle">
              <Loader2 size={12} className="animate-spin" /> {labels.loading}
            </p>
          ) : query.isError ? (
            <button type="button" className="text-status-danger-fg" onClick={() => query.refetch()}>
              {labels.loadFailed}
            </button>
          ) : annotations.length === 0 ? (
            <p className="text-fg-subtle">{labels.empty}</p>
          ) : (
            <ul className="space-y-1.5">
              {annotations.map((annotation) => (
                <li
                  key={annotation.id}
                  className={`rounded-lg border p-2 ${
                    annotation.status === "resolved"
                      ? "border-line/60 bg-chip/60 text-fg-subtle"
                      : "border-status-awaiting-border bg-status-awaiting-soft text-fg"
                  }`}
                >
                  <p className="whitespace-pre-wrap break-words">{annotation.body}</p>
                  <div className="mt-1 flex items-center gap-2 text-11 text-fg-subtle">
                    <span>{annotation.actor}</span>
                    <time dateTime={new Date(annotation.createdAt).toISOString()}>
                      {new Date(annotation.createdAt).toLocaleString()}
                    </time>
                    {annotation.snapshotVersion != null && (
                      <span>v{annotation.snapshotVersion}</span>
                    )}
                    <button
                      type="button"
                      className="btn-ghost btn-xs ml-auto"
                      disabled={changeStatus.isPending}
                      onClick={() =>
                        changeStatus.mutate({
                          annotationId: annotation.id,
                          status: annotation.status === "open" ? "resolved" : "open",
                        })
                      }
                    >
                      {annotation.status === "open" ? <Check size={11} /> : <RotateCcw size={11} />}
                      {annotation.status === "open" ? labels.resolve : labels.reopen}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <form
            className="space-y-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (body.trim()) create.mutate(body.trim());
            }}
          >
            <textarea
              className="input min-h-16 w-full resize-y text-12"
              maxLength={10_000}
              value={body}
              placeholder={labels.placeholder}
              aria-label={labels.inputLabel}
              onChange={(event) => setBody(event.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              {/* 同一行位置：出错显示错误文案，否则显示字数计数（上限与服务端一致） */}
              <span className={error ? "text-status-danger-fg" : "text-fg-subtle"}>
                {error ?? `${body.length}/10000`}
              </span>
              <button
                type="submit"
                className="btn btn-secondary btn-xs"
                disabled={!body.trim() || create.isPending}
              >
                {create.isPending && <Loader2 size={12} className="animate-spin" />} {labels.add}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
