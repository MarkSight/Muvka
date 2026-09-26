"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

/**
 * The locale owner supplies these labels when this independent control surface
 * is embedded. Keeping that mapping at the wiring boundary prevents a second
 * dictionary owner and makes project memory distinct from archive content.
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
  chunkId: string;
  chunkIndex: number;
  sessionId: string;
  sessionTitle: string;
  topics: string;
  createdAt: number;
  availability: "available" | "unavailable";
  unavailableReason?: ArchiveUnavailableReason;
  snippet?: string;
}

interface ArchivePage {
  items: ArchiveChunk[];
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
}

interface ArchiveRead {
  sessionId: string;
  chunkIndex: number;
  availability: "available" | "unavailable";
  unavailableReason?: ArchiveUnavailableReason;
  content?: string;
  truncated?: boolean;
}

interface ContextPin {
  id: string;
  messageId: string;
  enabled: boolean;
  order: number;
  message: { state: "available"; content: string } | { state: "unavailable" };
}

interface Page<T> {
  items: T[];
}

export interface RecallCounts {
  truncatedCount: number;
  unavailableCount: number;
}

class ContextRecallRequestError extends Error {
  constructor(readonly code: string) {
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
  const data = (await response.json()) as { error?: string } & T;
  if (!response.ok) throw new ContextRecallRequestError(data.error ?? "request_failed");
  return data;
}

function isPermissionDenied(error: unknown): boolean {
  return (
    error instanceof ContextRecallRequestError && ["unauthorized", "forbidden"].includes(error.code)
  );
}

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
 * A project-scoped control surface. It only calls the agent-memory API; it does
 * not own transcript wiring, turn-context construction, or archive storage.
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
  const [draftQuery, setDraftQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [archiveOffset, setArchiveOffset] = useState(0);
  const [read, setRead] = useState<ArchiveRead | null>(null);
  const memoryPath = `/api/projects/${projectId}/agent-memory`;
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
                      value={pin.order}
                      aria-label={labels.updatePin}
                      disabled={pinUpdate.isPending}
                      onChange={(event) => {
                        const order = Number(event.target.value);
                        if (Number.isInteger(order) && order >= 0)
                          pinUpdate.mutate({ pinId: pin.id, order });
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
                        if (window.confirm(labels.deletePinConfirm)) pinDelete.mutate(pin.id);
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
    </section>
  );
}
