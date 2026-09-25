"use client";

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, MessageSquare, RotateCcw } from "lucide-react";
import { useState } from "react";

type TargetKind = "storyboard" | "video_track";
interface Annotation {
  id: string;
  body: string;
  status: "open" | "resolved";
  actor: string;
  snapshotVersion: number | null;
  createdAt: number;
}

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
  const query = useQuery({
    queryKey,
    enabled: expanded,
    queryFn: () =>
      api<{ annotations: Annotation[] }>(
        `${endpoint}?targetKind=${encodeURIComponent(targetKind)}&targetId=${encodeURIComponent(targetId)}`,
      ),
  });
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
    <div className="border-t border-line/70 pt-2 text-xs">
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
              className="input min-h-16 w-full resize-y text-xs"
              maxLength={10_000}
              value={body}
              placeholder={labels.placeholder}
              aria-label={labels.inputLabel}
              onChange={(event) => setBody(event.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              <span className={error ? "text-status-danger-fg" : "text-fg-subtle"}>
                {error ?? `${body.length}/10000`}
              </span>
              <button
                type="submit"
                className="btn btn-xs"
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
