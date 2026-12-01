"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import {
  type TaskSubmissionResponse,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { storyboardDialogueLines } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useStoryboardBatch } from "./useStoryboardBatch";

interface DubbingRow {
  id: string;
  videoDesc?: unknown;
  audioPath?: string | null;
  audioState?: string;
  dialogueAudioStale?: boolean;
  audioError?: string | null;
}

export function EpisodeDialogueDubbing({
  projectId,
  episodeId,
  onGoToAudio,
}: {
  projectId: string;
  episodeId: string;
  onGoToAudio: () => void;
}) {
  const { t, locale } = useI18n();
  const { confirm, dialog } = useConfirm();
  const confirmBatch = useStoryboardBatch(projectId, confirm);
  const queryClient = useQueryClient();
  const queryKey = ["episode-dialogue-dubbing", projectId, episodeId];
  const storyboards = useQuery({
    queryKey,
    queryFn: () =>
      api<{ storyboards: DubbingRow[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}&view=summary`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(3000),
  });
  const dialogue = (storyboards.data?.storyboards ?? []).filter(
    (row) => storyboardDialogueLines(row.videoDesc).length,
  );
  const missing = dialogue.filter((row) => !row.audioPath || row.dialogueAudioStale);
  const isBusy = (row: DubbingRow) =>
    row.audioState === "queued" || row.audioState === "generating";
  const readyToSubmit = missing.filter((row) => !isBusy(row));
  const running = missing.length - readyToSubmit.length;
  const failures = [
    ...new Set(
      readyToSubmit
        .filter((row) => row.audioState === "failed")
        .map((row) => diagnosticReasonText(row.audioError || t.operationFailed, t, { locale })),
    ),
  ];
  const submit = useMutation({
    mutationFn: (storyboardIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/storyboards/tts`, {
        method: "POST",
        json: { storyboardIds, onlyMissing: true },
      }),
    onSuccess: async () => {
      invalidateTasksQuery(queryClient, projectId);
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  return (
    <section className="panel space-y-2 p-3" aria-label={t.episodeDubbingAction}>
      <p className="text-13 text-fg-muted">{t.episodeDubbingHelp}</p>
      {storyboards.isLoading ? (
        <output className="text-13">{t.loading}</output>
      ) : storyboards.isError ? (
        <button
          type="button"
          className="btn btn-outline btn-xs"
          onClick={() => void storyboards.refetch()}
        >
          {t.retry}
        </button>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {readyToSubmit.length > 0 && (
            <button
              type="button"
              className="btn btn-xs"
              disabled={submit.isPending || running > 0}
              onClick={() => {
                const ids = readyToSubmit.map((row) => row.id);
                void confirmBatch("tts", ids, null, false, () => submit.mutateAsync(ids)).catch(
                  () => false,
                );
              }}
            >
              {t.episodeDubbingAction} ({readyToSubmit.length})
            </button>
          )}
          {(running > 0 || submit.isPending) && <output className="text-13">{t.generating}</output>}
          {dialogue.length === 0 ? (
            <output className="text-13">{t.episodeDubbingNoDialogue}</output>
          ) : (
            <>
              <output className="text-13">
                {interpolateMessage(t.episodeDubbingProgress, {
                  ready: dialogue.length - missing.length,
                  total: dialogue.length,
                })}
              </output>
              {missing.length > 0 ? (
                <button type="button" className="btn btn-outline btn-xs" onClick={onGoToAudio}>
                  {t.episodeDubbingVoices}
                </button>
              ) : (
                <Link href={`/p/${projectId}/delivery`} className="btn btn-outline btn-xs">
                  {t.episodeDubbingDelivery}
                </Link>
              )}
            </>
          )}
        </div>
      )}
      {submit.isError && <p role="alert">{taskSubmissionErrorMessage(submit.error, t)}</p>}
      {failures.length > 0 && (
        <ul aria-live="polite" className="list-inside list-disc text-13 text-status-danger-fg">
          {failures.map((failure) => (
            <li key={failure}>{failure}</li>
          ))}
        </ul>
      )}
      {dialog}
    </section>
  );
}
