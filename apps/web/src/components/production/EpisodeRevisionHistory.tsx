"use client";

import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

export type EpisodeRevisionHistoryLabels = {
  title: string;
  retention(automaticLimit: number): string;
  savePointName: string;
  createSavePoint: string;
  loading: string;
  loadFailed: string;
  automaticSnapshot(version: number): string;
  restore: string;
  diffSummary(changed: number, opaque: number): string;
  restoreFailed: string;
  nextPage: string;
  previousPage: string;
};
type Row = { id: string; version: number; note: string; createdAt: number; named: boolean };
type Diff = {
  added: unknown[];
  removed: unknown[];
  modified: unknown[];
  reordered: unknown[];
  referenceChanged: unknown[];
  opaque: string[];
};
type History = {
  version: number;
  revisions: Row[];
  diff: Diff | null;
  retention: { automaticLimit: number };
  nextCursor: string | null;
};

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
  const refresh = () => client.invalidateQueries({ queryKey: baseKey, refetchType: "active" });
  const save = useMutation({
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
        <h2 className="text-sm font-medium text-fg-heading">{labels.title}</h2>
        {history.data ? (
          <p className="text-xs text-fg-muted">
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
          className="btn"
          disabled={!note.trim() || save.isPending}
          onClick={() => save.mutate()}
          type="button"
        >
          {labels.createSavePoint}
        </button>
      </div>
      {history.isLoading ? <p className="text-sm text-fg-muted">{labels.loading}</p> : null}
      {history.error ? <p className="text-sm text-status-danger-fg">{labels.loadFailed}</p> : null}
      <ol className="space-y-2">
        {history.data?.revisions.map((row) => (
          <li className="rounded-lg border border-line p-2" key={row.id}>
            <div className="flex items-center justify-between gap-2">
              <button
                className="text-left text-sm text-fg"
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
        <p className="text-xs text-fg-muted">{labels.diffSummary(changed, diff.opaque.length)}</p>
      ) : null}
      {restore.error ? (
        <p className="text-sm text-status-danger-fg">{labels.restoreFailed}</p>
      ) : null}
    </section>
  );
}
