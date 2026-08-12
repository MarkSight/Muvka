import type { TaskSubmissionResponse } from "@/lib/client/taskSubmission";
import {
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
} from "@/lib/client/taskSubmission";
import type { QueryClient } from "@tanstack/react-query";

export function invalidateEpisodeTrackGeneration(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  projectId: string,
  episodeId: string,
) {
  invalidateTaskSubmissionQueries(queryClient as QueryClient, projectId, [
    ["episode-tracks", projectId, episodeId],
    ["continuity-audit", projectId, episodeId],
  ]);
}

export async function retryContinuityConfirmationFailures(
  response: TaskSubmissionResponse,
  request: { trackIds: string[]; confirmed: boolean },
  confirm: (message: string) => Promise<boolean>,
  confirmationMessage: string,
  retry: (request: { trackIds: string[]; confirmed: boolean }) => void,
) {
  if (request.confirmed) return;
  const confirmationTrackIds = summarizeTaskSubmission(response).failures.flatMap((failure) => {
    const trackId = (failure as typeof failure & { trackId?: string }).trackId;
    return failure.code === "continuity_confirmation_required" && trackId ? [trackId] : [];
  });
  if (confirmationTrackIds.length > 0 && (await confirm(confirmationMessage))) {
    retry({ trackIds: confirmationTrackIds, confirmed: true });
  }
}
