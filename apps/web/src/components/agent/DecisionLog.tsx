"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

/**
 * T-E04-F05-021 owns the dictionary entries.  Keeping this contract here lets
 * the surface remain localized without making this component a second i18n
 * owner. The embedding UI maps these fields to the corresponding dictionary
 * keys when it is connected in T-E04-F03-019.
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

type CandidateStatus = "provisional" | "confirmed" | "rejected";

interface DecisionCandidate {
  id: string;
  sessionId: string;
  turnId: string;
  fingerprint: string;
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
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  candidateFingerprint: string | null;
}

interface Page<T> {
  items: T[];
}

interface DecisionConflict {
  decisionKey: string;
  existing: ConfirmedDecision[];
  candidate: DecisionCandidate;
  actions: readonly ("merge" | "keep_both")[];
}

class DecisionLogRequestError extends Error {
  constructor(
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(code);
  }
}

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

/** Project-scoped, human-operated view of extracted decision candidates. */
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
      setEditing(null);
      setConflict(null);
      invalidate();
    },
    onError: (error) => {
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
  const provisional = candidates.filter((candidate) => candidate.status === "provisional");
  const confirmedCandidates = candidates.filter((candidate) => candidate.status === "confirmed");
  const rejected = candidates.filter((candidate) => candidate.status === "rejected");
  const error = update.error ?? decisions.error;
  const permissionDenied =
    error instanceof DecisionLogRequestError && ["unauthorized", "forbidden"].includes(error.code);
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
