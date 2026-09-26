/**
 * 决策台账：把 Agent 从对话里抽出的决策候选摆给人工确认/改写/驳回，并列出已确认的决策。
 *
 * 数据通道：`/api/projects/<项目 id>/agent-memory` 的四类动作（`resource=candidates`、
 * `resource=decisions` 两个查询，`candidate_edit` / `candidate_confirm` / `candidate_reject`
 * 三个写动作）→ 本组件。确认后的决策由服务端进召回，本组件只负责审阅界面。
 * 边界：本组件不是 i18n owner，文案由嵌入方（设置 → 记忆）按 {@link DECISION_LOG_I18N_KEYS} 注入。
 * 渲染状态：loading、empty、error、permission_denied，另有冲突待裁决（`version_conflict`）。
 * 不变量：`provisional` 是唯一可编辑状态，改/确认/驳回三个按钮只在候选处于该状态时出现；
 * 冲突态下正文照旧渲染（否则用户看不到冲突依据）。
 */
"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

/**
 * 组件用到的字典键名，交给嵌入方映射成实际文案。
 *
 * 把映射留在接线边界，本组件就不会变成第二个字典 owner；键名本身由 i18n owner 维护。
 */
export const DECISION_LOG_I18N_KEYS = {
  title: "agentMemoryDecisionLog",
  provisional: "agentMemoryDecisionProvisional",
  confirmed: "agentMemoryDecisionConfirmed",
  rejected: "agentMemoryDecisionRejected",
  source: "agentMemoryDecisionSource",
  decisionKey: "agentMemoryDecisionKey",
  fingerprint: "agentMemoryDecisionFingerprint",
  edit: "agentMemoryDecisionEdit",
  save: "agentMemoryDecisionSave",
  confirm: "agentMemoryDecisionConfirm",
  reject: "agentMemoryDecisionReject",
  merge: "agentMemoryDecisionMerge",
  keepBoth: "agentMemoryDecisionKeepBoth",
  conflict: "agentMemoryDecisionConflict",
  empty: "agentMemoryDecisionEmpty",
  error: "agentMemoryDecisionError",
  permissionDenied: "agentMemoryDecisionPermissionDenied",
  sourceSession: "agentMemoryDecisionSourceSession",
  sourceTurn: "agentMemoryDecisionSourceTurn",
} as const;

/** 嵌入方要提供的文案集合；字段与 {@link DECISION_LOG_I18N_KEYS} 的键一一对应。 */
export interface DecisionLogLabels {
  title: string;
  provisional: string;
  confirmed: string;
  rejected: string;
  source: string;
  decisionKey: string;
  fingerprint: string;
  edit: string;
  save: string;
  confirm: string;
  reject: string;
  merge: string;
  keepBoth: string;
  conflict: string;
  empty: string;
  error: string;
  permissionDenied: string;
  sourceSession: string;
  sourceTurn: string;
  loading: string;
  cancel: string;
}

/** 候选的审阅状态：只有 `provisional` 可以改，确认与驳回都会把它钉成终态。 */
type CandidateStatus = "provisional" | "confirmed" | "rejected";

interface DecisionCandidate {
  id: string;
  sessionId: string;
  turnId: string;
  /** 候选内容的指纹，用来认出「同一段内容又被抽了一遍」的重复候选。 */
  fingerprint: string;
  /** 决策的业务键，同键不同内容会触发 `version_conflict`。 */
  decisionKey: string;
  title: string;
  content: string;
  status: CandidateStatus;
}

interface ConfirmedDecision {
  id: string;
  title: string;
  content: string;
  decisionKey: string | null;
  /** 来源会话；人工整理的决策可能没有，展示成 `—`。 */
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  candidateFingerprint: string | null;
}

interface Page<T> {
  items: T[];
}

/** `version_conflict` 的 details：同键的既有决策、被判冲突的候选与可选处置方式。 */
interface DecisionConflict {
  decisionKey: string;
  existing: ConfirmedDecision[];
  candidate: DecisionCandidate;
  actions: readonly ("merge" | "keep_both")[];
}

/**
 * 带稳定错误码与 `details` 的请求失败。
 *
 * 这里不复用 `lib/api` 的 `api()`：确认候选时服务端用 409 `version_conflict` 回传冲突明细，
 * 需要把 `details` 当结构化数据读，而不只是错误文案。
 */
class DecisionLogRequestError extends Error {
  /** `details` 只在冲突类错误里有意义，其他错误为 undefined；两者都原样透传给调用方。 */
  constructor(
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(code);
  }
}

/**
 * 打一次 agent-memory 请求并解出 JSON。
 *
 * 非 2xx 时抛 {@link DecisionLogRequestError}，`code` 取响应体 `error`（缺失时 `request_failed`），
 * `details` 原样带上，供调用方识别冲突。
 */
async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const response = await fetch(path, {
    ...rest,
    headers: { "Content-Type": "application/json", ...rest.headers },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const data = (await response.json()) as { error?: string; details?: unknown } & T;
  if (!response.ok) throw new DecisionLogRequestError(data.error ?? "request_failed", data.details);
  return data;
}

/**
 * 结构校验 `version_conflict` 的 `details`，确认是真冲突而不是别的错误顺带带了个 details。
 *
 * 只有 `details` 形状对得上才渲染冲突面板，所以这里必须检查到嵌套的 `candidate` 与 `actions`。
 */
function isConflict(value: unknown): value is DecisionConflict {
  if (!value || typeof value !== "object") return false;
  const input = value as Partial<DecisionConflict>;
  return (
    typeof input.decisionKey === "string" &&
    Array.isArray(input.existing) &&
    !!input.candidate &&
    Array.isArray(input.actions)
  );
}

/** 决策的来源出处（会话 id + 轮次 id）；两者都可能缺失，缺失时显示 `—`。 */
function source(labels: DecisionLogLabels, sessionId: string | null, turnId: string | null) {
  return (
    <dl className="mt-2 text-xs text-zinc-500">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <dt>{labels.source}</dt>
        <dd className="flex flex-wrap gap-x-3 gap-y-1">
          <span>
            {labels.sourceSession} <span className="font-mono">{sessionId ?? "—"}</span>
          </span>
          <span>
            {labels.sourceTurn} <span className="font-mono">{turnId ?? "—"}</span>
          </span>
        </dd>
      </div>
    </dl>
  );
}

/**
 * 单条候选的卡片：标题/正文/状态，加上决策键、指纹与来源出处。
 *
 * 只有 `provisional` 显示改/确认/驳回三个按钮——终态卡片的按钮点了也不会被服务端接受。
 * `pending` 期间三个按钮一起禁用，避免并发提交产生第二个冲突。
 */
function CandidateCard({
  candidate,
  labels,
  onEdit,
  onConfirm,
  onReject,
  pending,
}: {
  candidate: DecisionCandidate;
  labels: DecisionLogLabels;
  onEdit: (candidate: DecisionCandidate) => void;
  onConfirm: (candidateId: string, keepBoth?: boolean) => void;
  onReject: (candidateId: string) => void;
  pending: boolean;
}) {
  const editable = candidate.status === "provisional";
  return (
    <article className="rounded-xl border border-edge bg-panel/60 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          {candidate.title ? (
            <h3 className="text-sm font-medium text-white">{candidate.title}</h3>
          ) : null}
          <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{candidate.content}</p>
        </div>
        <span className="chip bg-zinc-800 text-zinc-300">
          {candidate.status === "provisional"
            ? labels.provisional
            : candidate.status === "confirmed"
              ? labels.confirmed
              : labels.rejected}
        </span>
      </div>
      <dl className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-500">
        <div className="flex gap-1">
          <dt>{labels.decisionKey}</dt>
          <dd className="font-mono">{candidate.decisionKey}</dd>
        </div>
        <div className="flex gap-1">
          <dt>{labels.fingerprint}</dt>
          <dd className="font-mono">{candidate.fingerprint}</dd>
        </div>
      </dl>
      {source(labels, candidate.sessionId, candidate.turnId)}
      {editable ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={pending}
            onClick={() => onEdit(candidate)}
          >
            {labels.edit}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={pending}
            onClick={() => onConfirm(candidate.id)}
          >
            {labels.confirm}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs text-status-danger-fg"
            disabled={pending}
            onClick={() => onReject(candidate.id)}
          >
            {labels.reject}
          </button>
        </div>
      ) : null}
    </article>
  );
}

/** 项目范围内、由人工操作的决策候选审阅视图；写入只经 agent-memory，确认后的召回不在这里。 */
export function DecisionLog({
  projectId,
  labels,
}: { projectId: string; labels: DecisionLogLabels }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<DecisionCandidate | null>(null);
  const [conflict, setConflict] = useState<DecisionConflict | null>(null);
  const key = ["agent-memory-decisions", projectId] as const;
  const memoryPath = `/api/projects/${projectId}/agent-memory`;
  const decisions = useQuery({
    queryKey: key,
    queryFn: async () => {
      // 候选与已确认决策一起取：分两次渲染会让「确认后候选消失、决策还没到」闪一下。
      // 一个请求失败整块进错误态，不做部分展示。
      const [candidateResponse, decisionResponse] = await Promise.all([
        request<{ candidates: Page<DecisionCandidate> }>(
          `${memoryPath}?resource=candidates&statuses=provisional,confirmed,rejected&limit=100`,
        ),
        request<{ decisions: Page<ConfirmedDecision> }>(
          `${memoryPath}?resource=decisions&limit=100`,
        ),
      ]);
      return {
        candidates: candidateResponse.candidates.items,
        confirmed: decisionResponse.decisions.items,
      };
    },
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: key });
  const update = useMutation({
    mutationFn: async (input: {
      action: "edit" | "confirm" | "reject";
      candidateId: string;
      keepBoth?: boolean;
      candidate?: DecisionCandidate;
    }) => {
      // 编辑走 PATCH（只改键/标题/正文），确认与驳回走 POST（会迁移状态）；两者都带 candidateId。
      if (input.action === "edit" && input.candidate) {
        return request(memoryPath, {
          method: "PATCH",
          json: {
            action: "candidate_edit",
            candidateId: input.candidateId,
            decisionKey: input.candidate.decisionKey,
            title: input.candidate.title,
            content: input.candidate.content,
          },
        });
      }
      return request(memoryPath, {
        method: "POST",
        json:
          input.action === "reject"
            ? { action: "candidate_reject", candidateId: input.candidateId }
            : {
                action: "candidate_confirm",
                candidateId: input.candidateId,
                ...(input.keepBoth ? { conflictResolution: "keep_both" } : {}),
              },
      });
    },
    onSuccess: () => {
      // 写成功后先退出编辑/冲突态再失效，避免表单悬在新数据上。
      setEditing(null);
      setConflict(null);
      invalidate();
    },
    onError: (error) => {
      // 只有带合法 details 的 version_conflict 进冲突面板；其他错误交给通用错误提示，
      // 免得把不认识的结构当冲突渲染。
      if (
        error instanceof DecisionLogRequestError &&
        error.code === "version_conflict" &&
        isConflict(error.details)
      ) {
        setConflict(error.details);
      }
    },
  });
  const candidates = decisions.data?.candidates ?? [];
  // 候选按状态分三组渲染；`confirmed` 组里还要并上已确认决策（人工整理的决策没有候选行）。
  const provisional = candidates.filter((candidate) => candidate.status === "provisional");
  const confirmedCandidates = candidates.filter((candidate) => candidate.status === "confirmed");
  const rejected = candidates.filter((candidate) => candidate.status === "rejected");
  const error = update.error ?? decisions.error;
  const permissionDenied =
    error instanceof DecisionLogRequestError && ["unauthorized", "forbidden"].includes(error.code);
  // 冲突本身也是一次写入失败（update.error 有值），但正文必须继续渲染，用户才有依据裁决。
  const showContent = !error || conflict !== null;

  return (
    <section className="space-y-3" aria-label={labels.title}>
      <h2 className="text-sm font-medium text-white">{labels.title}</h2>
      {decisions.isLoading ? (
        <div className="panel flex items-center gap-2 p-3 text-sm text-zinc-400">
          <Loader2 size={14} className="animate-spin" />
          {labels.loading}
        </div>
      ) : null}
      {permissionDenied ? (
        <div className="panel p-3 text-sm text-status-warning-fg">{labels.permissionDenied}</div>
      ) : null}
      {error && !permissionDenied && !conflict ? (
        <div className="panel p-3 text-sm text-status-danger-fg">{labels.error}</div>
      ) : null}
      {showContent && editing ? (
        <form
          className="panel space-y-3 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate({ action: "edit", candidateId: editing.id, candidate: editing });
          }}
        >
          <input
            className="input w-full"
            value={editing.decisionKey}
            onChange={(event) => setEditing({ ...editing, decisionKey: event.target.value })}
            aria-label={labels.decisionKey}
          />
          <input
            className="input w-full"
            value={editing.title}
            onChange={(event) => setEditing({ ...editing, title: event.target.value })}
            aria-label={labels.edit}
          />
          <textarea
            className="input min-h-24 w-full"
            value={editing.content}
            onChange={(event) => setEditing({ ...editing, content: event.target.value })}
            aria-label={labels.edit}
          />
          <div className="flex gap-2">
            <button type="submit" className="btn btn-xs" disabled={update.isPending}>
              {labels.save}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={update.isPending}
              onClick={() => setEditing(null)}
            >
              {labels.cancel}
            </button>
          </div>
        </form>
      ) : null}
      {showContent && conflict ? (
        <div className="panel space-y-3 border-status-warning-border p-3">
          <p className="text-sm text-status-warning-fg">{labels.conflict}</p>
          <p className="text-xs text-zinc-400">
            {labels.decisionKey}: <span className="font-mono">{conflict.decisionKey}</span>
          </p>
          {conflict.existing.map((decision) => (
            <div
              key={decision.id}
              className="rounded-lg border border-edge p-2 text-sm text-zinc-300"
            >
              {decision.title || decision.content}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={update.isPending}
              onClick={() => {
                // 合并＝把这条候选放进编辑表单，改完由用户自己提交确认，不自动落库。
                setEditing(conflict.candidate);
                setConflict(null);
              }}
            >
              {labels.merge}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={update.isPending}
              onClick={() =>
                // 两者并存：显式告诉服务端按 keep_both 落一条，不再走冲突分支。
                update.mutate({
                  action: "confirm",
                  candidateId: conflict.candidate.id,
                  keepBoth: true,
                })
              }
            >
              {labels.keepBoth}
            </button>
          </div>
        </div>
      ) : null}
      {showContent &&
      !decisions.isLoading &&
      !decisions.error &&
      candidates.length === 0 &&
      (decisions.data?.confirmed.length ?? 0) === 0 ? (
        <div className="panel p-3 text-sm text-zinc-500">{labels.empty}</div>
      ) : null}
      {showContent && provisional.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-zinc-400">{labels.provisional}</h3>
          {provisional.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              labels={labels}
              onEdit={setEditing}
              onConfirm={(candidateId, keepBoth) =>
                update.mutate({ action: "confirm", candidateId, keepBoth })
              }
              onReject={(candidateId) => update.mutate({ action: "reject", candidateId })}
              pending={update.isPending}
            />
          ))}
        </div>
      ) : null}
      {showContent &&
      (confirmedCandidates.length > 0 || (decisions.data?.confirmed.length ?? 0) > 0) ? (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-zinc-400">{labels.confirmed}</h3>
          {confirmedCandidates.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              labels={labels}
              onEdit={setEditing}
              onConfirm={(candidateId, keepBoth) =>
                update.mutate({ action: "confirm", candidateId, keepBoth })
              }
              onReject={(candidateId) => update.mutate({ action: "reject", candidateId })}
              pending={update.isPending}
            />
          ))}
          {decisions.data?.confirmed.map((decision) => (
            <article key={decision.id} className="rounded-xl border border-edge bg-panel/60 p-3">
              <h3 className="text-sm font-medium text-white">{decision.title}</h3>
              <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{decision.content}</p>
              {source(labels, decision.sourceSessionId, decision.sourceTurnId)}
            </article>
          ))}
        </div>
      ) : null}
      {showContent && rejected.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-zinc-400">{labels.rejected}</h3>
          {rejected.map((candidate) => (
            <CandidateCard
              key={candidate.id}
              candidate={candidate}
              labels={labels}
              onEdit={setEditing}
              onConfirm={(candidateId, keepBoth) =>
                update.mutate({ action: "confirm", candidateId, keepBoth })
              }
              onReject={(candidateId) => update.mutate({ action: "reject", candidateId })}
              pending={update.isPending}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
