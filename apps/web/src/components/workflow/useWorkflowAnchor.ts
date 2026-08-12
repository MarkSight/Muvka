"use client";

import { api } from "@/lib/api";
import {
  WORKFLOW_ANCHOR_VERSION,
  type WorkflowAnchor,
  WorkflowAnchorSchema,
  type WorkflowSession,
  type WorkflowTrackMode,
} from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

const WRITE_DEBOUNCE_MS = 800;
type WorkflowSessionResponse = WorkflowSession & {
  anchorTargetExists?: boolean;
  anchorDescription?: string | null;
};

export function useWorkflowAnchor(projectId: string) {
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: ["workflowSession", projectId],
    queryFn: () => api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`),
    staleTime: 30_000,
  });
  const [localAnchor, setLocalAnchor] = useState<WorkflowAnchor | null>(null);
  const [localTrackModes, setLocalTrackModes] = useState<Record<string, WorkflowTrackMode>>({});
  const timer = useRef<number | null>(null);
  const lastSaved = useRef<string>("");
  const save = useMutation({
    mutationFn: (anchor: WorkflowAnchor | null) =>
      api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`, {
        method: "PUT",
        json: { anchor },
      }),
    onSuccess: (next) => {
      lastSaved.current = JSON.stringify(next.anchor);
      queryClient.setQueryData(["workflowSession", projectId], next);
    },
  });

  useEffect(() => {
    if (!session.data) return;
    setLocalAnchor(session.data.anchor ?? null);
    setLocalTrackModes(session.data.trackModeByEpisode ?? {});
    lastSaved.current = JSON.stringify(session.data.anchor ?? null);
  }, [session.data]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const scheduleSave = useCallback(
    (anchor: WorkflowAnchor | null) => {
      const serialized = JSON.stringify(anchor);
      if (serialized === lastSaved.current) return;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        save.mutate(anchor);
      }, WRITE_DEBOUNCE_MS);
    },
    [save],
  );

  const setAnchor = useCallback(
    (patch: Partial<WorkflowAnchor>) => {
      const current = localAnchor ?? {};
      const parsed = WorkflowAnchorSchema.safeParse({
        ...current,
        ...patch,
        version: WORKFLOW_ANCHOR_VERSION,
        updatedAt: patch.updatedAt ?? Date.now(),
      });
      if (!parsed.success) return false;
      const next = parsed.data;
      setLocalAnchor((previous) => {
        if (JSON.stringify(previous) === JSON.stringify(next)) return previous;
        return next;
      });
      scheduleSave(next);
      return true;
    },
    [localAnchor, scheduleSave],
  );

  const clearAnchor = useCallback(() => {
    setLocalAnchor(null);
    scheduleSave(null);
  }, [scheduleSave]);

  const setTrackMode = useCallback(
    (episodeId: string, mode: WorkflowTrackMode) => {
      setLocalTrackModes((previous) => ({ ...previous, [episodeId]: mode }));
      api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`, {
        method: "PUT",
        json: { trackModeByEpisode: { [episodeId]: mode } },
      })
        .then((next) => {
          setLocalTrackModes(next.trackModeByEpisode ?? {});
          queryClient.setQueryData(["workflowSession", projectId], next);
        })
        .catch(() => undefined);
    },
    [projectId, queryClient],
  );

  return {
    anchor: localAnchor,
    trackModeByEpisode: localTrackModes,
    anchorTargetExists: session.data?.anchorTargetExists ?? true,
    anchorDescription: session.data?.anchorDescription ?? null,
    isLoading: session.isLoading,
    isSaving: save.isPending,
    saveError: save.error,
    setAnchor,
    clearAnchor,
    setTrackMode,
  };
}
