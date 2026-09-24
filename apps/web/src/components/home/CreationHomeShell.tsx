"use client";

import "./creationHome.css";

/**
 * Creation home shell (首页会话式生成与项目选择 D-001/D-010/D-011/D-012,
 * T-E06-F01-031) + left creation session rail wiring (D-005, T-E06-F05-035)
 * + central workspace wiring (D-001/D-002/D-003, T-E06-F02-032/033/034)
 * + timeline / asset picker / asset inspector wiring (T-E06-F07-037/038).
 *
 * 20260912 创作首页视觉重设计（修正版）: the session rail keeps its D-011
 * persistent geometry (248px/232px columns, 72px icon rail on tablet, drawer
 * below 768 — only visual polish); the asset inspector is a 360px overlay
 * slide-over at every tier, default collapsed, toggled from the top bar. The
 * composer renders inside the new glass card frame with upload/reference
 * quick actions.
 *
 * The shell owns exactly three things:
 *   1. the four-tier responsive layout — geometry lives in creationHome.css,
 *      tier decisions in viewportModel.ts (no `window.innerWidth` branching
 *      anywhere else);
 *   2. drawer mutual exclusion — history and assets never open together;
 *   3. session list + workspace data — react-query owns `GET
 *      /api/creation/threads`, `GET /api/projects`, the C-003 request
 *      digests and the C-007 asset pages; the validate/submit/archive fetch
 *      implementations live in lib/client/creationHomeClient.ts and are
 *      orchestrated here, so CreationWorkspace / GenerationComposer /
 *      CreationTimeline / AssetPicker / CreationAssetInspector stay
 *      props-driven (D-012).
 *
 * The central slot keeps accepting `children` (custom content wins over the
 * default workspace); the asset inspector slot (`inspector`) falls back to
 * the default CreationAssetInspector + AssetPicker composition when absent.
 */

import { ConnectionStatusLight } from "@/components/ConnectionStatusLight";
import { ErrorPage } from "@/components/ErrorPage";
import { GenerationComposer } from "@/components/generation/GenerationComposer";
import {
  initialGenerationRecipe,
  withRecipeInputs,
} from "@/components/generation/creationComposerModel";
import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { api } from "@/lib/api";
import { type StreamState, getGenerationStreamClient } from "@/lib/client/creationGenerationStream";
import {
  type CreationRequestSummaryRow,
  type GenerationValidateResult,
  type MediaArchivePreview,
  candidateDownloadFilename,
  commitMediaArchive,
  createCreationThread,
  fetchCreationTimelineRequests,
  isUploadedVersion,
  listCreationAssets,
  previewMediaArchive,
  submitGeneration,
  triggerMediaVersionDownload,
  uploadCreationAssets,
  validateGenerationDraft,
} from "@/lib/client/creationHomeClient";
import { clearCurrentUserCache, currentUserQueryOptions } from "@/lib/client/currentUser";
import { type DeriveOperation, createDerivation } from "@/lib/client/generationDeriveClient";
import { projectSummariesQueryOptions, projectTypeDisplayName } from "@/lib/client/projects";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type {
  CreationScopeSelection,
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
} from "@markartland/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AtSign, PanelLeft, PanelRight, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AssetPicker } from "./AssetPicker";
import { CreationAssetInspector } from "./CreationAssetInspector";
import { CreationScopeShelf } from "./CreationScopeShelf";
import {
  CreationSessionPrimaryAction,
  CreationSessionRail,
  CreationSessionSearch,
} from "./CreationSessionRail";
import { CreationTimeline } from "./CreationTimeline";
import { CreationWorkspace } from "./CreationWorkspace";
import {
  type AssetPickerItem,
  type AssetPickerTab,
  type PickerProject,
  appendPickerSelection,
  inferReferenceRole,
  mergeAssetPage,
  pickerAssetsUrl,
  pickerSelectionsFromRecipe,
} from "./assetPickerModel";
import { findAssetVersionById } from "./creationAssetInspectorModel";
import type { ScopeShelfProject } from "./creationScopeShelfModel";
import type { TimelineOutputView, TimelineRequestView } from "./creationTimelineModel";
import {
  appendTimelinePage,
  hasActiveTimelineRequest,
  timelineRequestViewModels,
} from "./creationTimelineModel";
import {
  type DrawerId,
  type DrawerState,
  appendSessionPage,
  readLastOpenedThreadId,
  resolveExclusiveDrawer,
  restorableThreadId,
  sessionThreadsUrl,
  visibleSessions,
  writeLastOpenedThreadId,
} from "./sessionRailModel";
import {
  type ViewportTier,
  hasRailToggle,
  resolveInspectorMode,
  resolveRailMode,
  useViewportTier,
} from "./viewportModel";

/** Fields the rail needs from the `GET /api/creation/threads` DTO (T026). */
interface CreationThreadSummary {
  id: string;
  title: string;
  scopeKind: "private" | "project";
  projectId: string | null;
  lastSubmittedAt: number;
  deletedAt: number;
  favorite: boolean;
}

const THREADS_QUERY_KEY = "creationThreads";

/**
 * F-019/D-009: cross-region operation errors go to the shared Feedback owner
 * (the same store the project pages publish to) instead of a page-local banner.
 * `mergeKey` collapses a repeated failure of the same operation into one toast
 * instead of stacking duplicates; field-level capability conflicts stay inside
 * the composer (they are not routed through here). A blank message falls back to
 * the merge key so the store's non-empty-message contract always holds.
 */
export function notifyHomeOperationError(message: string, mergeKey: string): void {
  useFeedbackStore.getState().notify({
    tone: "error",
    message: message.trim() || mergeKey,
    mergeKey,
  });
}

export function CreationHomeShell({
  children,
  inspector,
  initialTier,
  initialActiveThreadId,
  onThreadSelect,
}: {
  /** Central workspace slot (CreationWorkspace owner, T-E06-F02-032). */
  children?: ReactNode;
  /** Right asset inspector slot (CreationAssetInspector owner, T-E06-F07-037). */
  inspector?: ReactNode;
  /** Tier rendered before the viewport is measured (SSR / static tests). */
  initialTier?: ViewportTier;
  /**
   * Active thread id (SSR / static tests). Follows the same pattern as
   * `initialTier`: when provided it seeds the internal state so the first
   * render reflects the correct workspace view without requiring a click /
   * restore effect. The component remains the single state owner after mount.
   */
  initialActiveThreadId?: string | null;
  /**
   * Callback fired when a thread is selected via the rail or after a
   * successful submission. The shell always updates its internal state
   * regardless of whether this callback is provided.
   */
  onThreadSelect?: (threadId: string) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const tier = useViewportTier(initialTier);

  const [searchQuery, setSearchQuery] = useState("");
  const [drawers, setDrawers] = useState<DrawerState>({ historyOpen: false, assetsOpen: false });
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(
    initialActiveThreadId !== undefined ? initialActiveThreadId : null,
  );

  // --- Central workspace draft state (T-E06-F02-032 / T-E06-F03-033) -------
  // D-002 #1: the empty-state draft defaults to private scope, image modality.
  const [draftRecipe, setDraftRecipe] = useState<GenerationRecipe>(() => initialGenerationRecipe());
  const [draftScope, setDraftScope] = useState<CreationScopeSelection>({ kind: "private" });
  const [validateResult, setValidateResult] = useState<GenerationValidateResult | null>(null);
  const [submitConflicts, setSubmitConflicts] = useState<GenerationCapabilityConflict[]>([]);
  const [submitPending, setSubmitPending] = useState(false);
  const [submitError, setSubmitError] = useState<"failed" | "idempotency" | null>(null);

  // --- Asset picker / inspector state (T-E06-F06-036 / T-E06-F08-038) -------
  const [pickerTab, setPickerTab] = useState<AssetPickerTab>("private");
  const [pickerProjectId, setPickerProjectId] = useState<string | null>(null);
  const [inspectorVersionId, setInspectorVersionId] = useState<string | null>(null);
  const [archiveProjectId, setArchiveProjectId] = useState<string | null>(null);
  const [archivePreview, setArchivePreview] = useState<MediaArchivePreview | null>(null);
  const [archivePending, setArchivePending] = useState(false);
  const [archiveError, setArchiveError] = useState(false);
  // F-015/F-019: upload transport state shared by the composer's inline
  // upload chip and the asset drawer's upload tab; failures report through
  // the shared Feedback owner instead of a page-local banner.
  const [uploadPending, setUploadPending] = useState(false);
  const [generationStreamState, setGenerationStreamState] = useState<StreamState>("disconnected");

  const me = useQuery(currentUserQueryOptions());
  /** Owner of the persisted last-opened-thread key (refresh restore, D-005). */
  const meUserId = me.data?.user?.id ?? null;

  // Same entry contract as the previous `/` page: anonymous visitors land on
  // the login screen instead of staring at permanently failing queries.
  useEffect(() => {
    if (me.data && !me.data.user) {
      router.push("/login");
    }
  }, [me.data, router]);

  const threadsQuery = useInfiniteQuery({
    queryKey: [THREADS_QUERY_KEY, searchQuery],
    queryFn: ({ pageParam }) =>
      api<{ items: CreationThreadSummary[]; nextCursor: string | null }>(
        sessionThreadsUrl({ cursor: pageParam || null, query: searchQuery }),
      ),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: !!me.data?.user,
  });

  const threadItems = useMemo(
    () =>
      (threadsQuery.data?.pages ?? []).reduce<CreationThreadSummary[]>(
        (merged, page) => appendSessionPage(merged, page.items),
        [],
      ),
    [threadsQuery.data],
  );

  const railItems = useMemo(
    () => visibleSessions(threadItems, searchQuery),
    [threadItems, searchQuery],
  );

  // --- Refresh restore (D-002/D-005, 20260912 浏览器实测修复) ---------------
  // The last opened thread id is persisted per user; on boot the stored id is
  // restored once the session list has loaded and still shows it.
  // The server list is the restore truth — only the thread id comes from
  // storage, request content is always re-fetched from the API.
  //
  // Note: this effect does NOT use a one-shot `restoreAttemptedRef` guard.
  // The earlier guard (`restoreAttemptedRef.current = true` before the
  // restore succeeded) caused a permanent skip when threadItems hadn't
  // loaded the target thread yet — e.g. on SSR hydration where the first
  // data set doesn't include the thread, or when the thread is on a later
  // cursor page.  Without the ref, the effect retries naturally on every
  // dependency change until restore succeeds (the `if (activeThreadId)`
  // guard below prevents overwriting a session once it is restored).
  useEffect(() => {
    if (!meUserId || threadsQuery.isPending) return; // 列表尚未可见，不猜。
    if (activeThreadId) return; // 已经在某个会话里（如刚提交），不打断。
    if (typeof window === "undefined") return;
    const stored = readLastOpenedThreadId(window.localStorage, meUserId);
    const restorable = restorableThreadId(stored, threadItems);
    if (restorable) setActiveThreadId(restorable);
  }, [meUserId, threadsQuery.isPending, threadItems, activeThreadId]);

  useEffect(() => {
    if (!meUserId || !activeThreadId || typeof window === "undefined") return;
    writeLastOpenedThreadId(window.localStorage, meUserId, activeThreadId);
  }, [meUserId, activeThreadId]);

  // D-003 shelf cards: recent projects; trashed rows never reach the shelf.
  const projectsQuery = useQuery({
    ...projectSummariesQueryOptions(),
    enabled: !!me.data?.user,
  });

  const scopeProjects = useMemo<ScopeShelfProject[]>(
    () =>
      (projectsQuery.data?.projects ?? [])
        .filter((row) => row.deletedAt === 0)
        .map((row) => ({
          id: row.id,
          name: row.name,
          // Raw scenario id: the card localizes the scene label AND resolves
          // its "enter project" route from it (single registry owner).
          projectType: row.projectType,
          // Localized scene labels belong to T-E06-F09-039; pass the raw type.
          sceneLabel: projectTypeDisplayName(row.projectType, t),
          latestActivityAt: row.updatedAt,
          accessible: true,
        })),
    [projectsQuery.data, t],
  );

  // T036: the picker/inspector only need id+name; authorization happens
  // server-side on every assets fetch (D-004 统一 404).
  const pickerProjects = useMemo<PickerProject[]>(
    () => scopeProjects.map((project) => ({ id: project.id, name: project.name })),
    [scopeProjects],
  );

  // --- C-007 asset pages for the picker (T-E06-F06-036) ---------------------
  // "upload" never fetches (transport is injected, no upload API here);
  // "session"/"project" fetch only once their required scope param exists.
  const assetTab = pickerTab === "upload" ? null : pickerTab;
  const pickerUrl = pickerAssetsUrl(pickerTab, {
    threadId: activeThreadId,
    projectId: pickerProjectId,
  });
  const canFetchAssets = !!me.data?.user && assetTab !== null && pickerUrl !== null;
  const assetsQuery = useInfiniteQuery({
    queryKey: ["creationAssets", pickerTab, pickerProjectId, activeThreadId],
    queryFn: ({ pageParam }) => {
      if (!assetTab) throw new Error("assetTab should not be null when enabled");
      return listCreationAssets({
        tab: assetTab,
        threadId: activeThreadId,
        projectId: pickerProjectId,
        cursor: pageParam || null,
      });
    },
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: canFetchAssets,
  });

  const pickerItems = useMemo<AssetPickerItem[]>(
    () =>
      (assetsQuery.data?.pages ?? []).reduce<AssetPickerItem[]>(
        (merged, page) => mergeAssetPage(merged, page.items),
        [],
      ),
    [assetsQuery.data],
  );

  // The inspector inspects whichever version the picker or the timeline
  // selected; it resolves through the loaded asset pages.
  const inspectorVersion = useMemo(
    () => findAssetVersionById(pickerItems, inspectorVersionId),
    [pickerItems, inspectorVersionId],
  );

  const pickerSelectedKeys = useMemo(
    () => pickerSelectionsFromRecipe(draftRecipe.inputs),
    [draftRecipe],
  );

  // --- C-003 request digests for the timeline (T-E06-F07-037) ---------------
  // Each row already carries its own `outputs` (joined server-side, 2026-09-13
  // — local ComfyUI generation wiring), so the view models are built directly
  // from the fetched rows. There is no live-push yet (the SSE stream route
  // exists but nothing here subscribes to it), so a request that's still
  // dispatching/polling is picked up by a fast poll instead of going stale
  // until the next full page load.
  const timelineQuery = useInfiniteQuery({
    queryKey: ["creationTimeline", activeThreadId],
    queryFn: ({ pageParam }) => {
      if (!activeThreadId) throw new Error("timeline_requires_thread");
      return fetchCreationTimelineRequests(activeThreadId, pageParam || null);
    },
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.requests.nextCursor ?? undefined,
    enabled: !!me.data?.user && !!activeThreadId,
    refetchInterval: (query) => {
      const firstPage = query.state.data?.pages[0];
      return firstPage &&
        hasActiveTimelineRequest(firstPage.requests.items) &&
        generationStreamState !== "connected"
        ? 2500
        : false;
    },
  });

  const timelineRows = useMemo<CreationRequestSummaryRow[]>(
    () =>
      (timelineQuery.data?.pages ?? []).reduce<CreationRequestSummaryRow[]>(
        (merged, page) => appendTimelinePage(merged, page.requests.items),
        [],
      ),
    [timelineQuery.data],
  );

  const timelineRequests = useMemo(() => timelineRequestViewModels(timelineRows), [timelineRows]);
  const activeGenerationRequestKey = useMemo(
    () =>
      timelineRequests
        .filter((request) => ["accepted", "queued", "running"].includes(request.state))
        .map((request) => request.id)
        .sort()
        .join("\0"),
    [timelineRequests],
  );

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const activeIds = activeGenerationRequestKey ? activeGenerationRequestKey.split("\0") : [];
    if (activeIds.length === 0) {
      setGenerationStreamState("disconnected");
      return;
    }
    const stream = getGenerationStreamClient(queryClient);
    const removeStateListener = stream.onStateChange(setGenerationStreamState);
    const removeIdentityListener = stream.onIdentityExpired(() => {
      clearCurrentUserCache(queryClient);
      queryClient.clear();
      router.replace("/login");
    });
    for (const requestId of activeIds) stream.subscribe(requestId);
    setGenerationStreamState(stream.state);
    return () => {
      removeStateListener();
      removeIdentityListener();
      for (const requestId of activeIds) stream.unsubscribe(requestId);
    };
  }, [activeGenerationRequestKey, queryClient, router]);

  // D-004: the committed session's immutable scope, derived from the thread
  // list DTO for the read-only chip.
  const activeThread = useMemo(
    () => threadItems.find((item) => item.id === activeThreadId) ?? null,
    [threadItems, activeThreadId],
  );
  const activeScope: CreationScopeSelection | null = activeThread
    ? activeThread.scopeKind === "project" && activeThread.projectId
      ? { kind: "project", projectId: activeThread.projectId }
      : { kind: "private" }
    : null;

  const invalidateThreads = useCallback(
    () => queryClient.invalidateQueries({ queryKey: [THREADS_QUERY_KEY] }),
    [queryClient],
  );

  /**
   * 20260912 浏览器实测修复: THE one switch-to-session path — the rail's
   * session click and the first submission both go through `openThread`, so
   * "open an existing session" and "land on the timeline after submit" can
   * never drift apart (D-005). Opening a session also retracts the history
   * drawer (tablet/mobile tap-select).
   *
   * Root cause / wiring chain (20260912):
   * 1. CreationSessionRail renders items; clicking a session calls
   *    props.onSelectThread(item.id)
   * 2. Shell passes onSelectThread={openThread} to the rail
   * 3. openThread(threadId) calls setActiveThreadId(threadId) and closes
   *    any open drawer
   * 4. The workspace component (CreationWorkspace) receives the new
   *    activeThreadId via props and calls resolveWorkspaceView("ready",
   *    activeThreadId) which returns "timeline" when activeThreadId is
   *    truthy, causing the timeline view (not the hero) to render.
   *
   * The onThreadSelect callback lets parent components observe the
   * thread-selection event without intercepting it; internal state is
   * always updated regardless.
   */
  const openThread = useCallback(
    (threadId: string) => {
      setActiveThreadId(threadId);
      onThreadSelect?.(threadId);
      setDrawers((current) =>
        current.historyOpen ? resolveExclusiveDrawer(current, "history", false) : current,
      );
    },
    [onThreadSelect],
  );

  /**
   * D-002/D-005: "New session" starts a local draft. The authoritative thread
   * is created by the first successful submit with the chosen scope; creating
   * it here would leave an orphan row on every abandoned draft and would keep
   * the previous timeline visibly active.
   */
  const startNewDraft = useCallback(() => {
    setActiveThreadId(null);
    setDraftRecipe(initialGenerationRecipe());
    setDraftScope({ kind: "private" });
    setValidateResult(null);
    setSubmitConflicts([]);
    setSubmitError(null);
    setPendingDeleteId(null);
    setDrawers((current) =>
      current.historyOpen ? resolveExclusiveDrawer(current, "history", false) : current,
    );
    if (meUserId && typeof window !== "undefined") {
      writeLastOpenedThreadId(window.localStorage, meUserId, null);
    }
  }, [meUserId]);

  const renameThread = useMutation({
    mutationFn: (input: { id: string; title: string }) =>
      api(`/api/creation/threads/${input.id}`, {
        method: "PATCH",
        json: { title: input.title },
      }),
    onSuccess: invalidateThreads,
    onError: (err) => notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-rename"),
  });

  const favoriteThread = useMutation({
    mutationFn: (input: { id: string; favorite: boolean }) =>
      api(`/api/creation/threads/${input.id}`, {
        method: "PATCH",
        json: { favorite: input.favorite },
      }),
    onSuccess: invalidateThreads,
    onError: (err) =>
      notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-favorite"),
  });

  const deleteThread = useMutation({
    mutationFn: (threadId: string) =>
      api(`/api/creation/threads/${threadId}`, { method: "DELETE" }),
    onSuccess: (_data, deletedThreadId) => {
      setPendingDeleteId(null);
      void invalidateThreads().catch(() => {});
      if (activeThreadId === deletedThreadId) {
        setActiveThreadId(null);
        setDraftRecipe(initialGenerationRecipe());
        setDraftScope({ kind: "private" });
      }
      // 刷新恢复的真相是服务端列表——被删除的会话不再可恢复。
      if (meUserId && typeof window !== "undefined") {
        const stored = readLastOpenedThreadId(window.localStorage, meUserId);
        if (stored === deletedThreadId) {
          writeLastOpenedThreadId(window.localStorage, meUserId, null);
        }
      }
    },
    onError: (err) => {
      setPendingDeleteId(null);
      notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-delete");
    },
  });

  /**
   * Remote validate pass for the composer (C-004): the composer debounces the
   * request itself (300ms) and only asks; the shell owns the fetch. A failed
   * precheck degrades to "no remote answer" — local capability feedback and
   * the next debounced attempt cover recovery.
   */
  const handleValidateRequest = useCallback(
    async (recipe: GenerationRecipe) => {
      try {
        setValidateResult(
          await validateGenerationDraft({
            scope: draftScope,
            threadId: activeThreadId ?? undefined,
            recipe,
          }),
        );
      } catch {
        setValidateResult(null);
      }
    },
    [draftScope, activeThreadId],
  );

  // D-017: the first legal profile from the validate precheck drives the UI.
  // While the draft is illegal (e.g. the very first video draft), the spec bar
  // still renders the real matrix for the draft's modality (D-009) so the
  // user can steer into a legal combination instead of a degenerate fallback.
  const composerCapability = useMemo(
    () =>
      validateResult
        ? validateResult.valid
          ? (validateResult.capabilities[0] ?? null)
          : // Illegal draft: render the real matrix for the draft's OWN modality
            // only. Cross-modality fallbacks (a video profile on an image draft)
            // manufacture a nonsense modality conflict and disable submit.
            (validateResult.allCapabilities.find(
              (entry) => entry.modality === validateResult.normalizedRecipe?.modality,
            ) ?? null)
        : null,
    [validateResult],
  );

  /**
   * D-002 #6 first-submission closure: create the thread for the chosen draft
   * scope (uncommitted sessions only), freeze the request via POST
   * /api/generations and switch to the timeline IN PLACE — never a navigation.
   */
  const submitDraft = useCallback(
    async (recipe: GenerationRecipe, requestId: string) => {
      setSubmitPending(true);
      setSubmitError(null);
      setSubmitConflicts([]);
      try {
        let threadId = activeThreadId;
        if (!threadId) threadId = (await createCreationThread(draftScope)).id;
        const outcome = await submitGeneration({ threadId, recipe, requestId });
        if (!outcome.ok) {
          if (outcome.failure.kind === "capability_conflict") {
            setSubmitConflicts(outcome.failure.conflicts);
          } else if (outcome.failure.kind === "idempotency_conflict") {
            setSubmitError("idempotency");
          } else {
            setSubmitError("failed");
          }
          return;
        }
        void invalidateThreads().catch(() => {});
        // The submit only changes `activeThreadId` (and therefore refetches
        // the timeline) on the FIRST submission of a session — every later
        // send in the same thread reused the same query key and would
        // otherwise sit stale until the next poll tick or reload.
        void queryClient.invalidateQueries({ queryKey: ["creationTimeline", threadId] });
        openThread(threadId);
        // Sent: clear the composer for the next turn, same as a chat input —
        // otherwise the prompt/references from the just-submitted request
        // linger and look like the send silently did nothing.
        setDraftRecipe(initialGenerationRecipe(recipe.modality, composerCapability));
      } catch {
        setSubmitError("failed");
      } finally {
        setSubmitPending(false);
      }
    },
    [activeThreadId, composerCapability, draftScope, invalidateThreads, openThread, queryClient],
  );

  const validateConflicts = validateResult && !validateResult.valid ? validateResult.conflicts : [];

  // --- Picker/timeline → composer reference wiring (T036/T037) ---------------
  // The picker model dedupes (same version + same role) and renumbers; the
  // recipe's frozenHash stays a client placeholder that the submit API
  // overwrites from the version row (D-024 服务端裁决).
  const handleAddToReferences = useCallback((asset: AssetPickerItem, role: GenerationInputRole) => {
    setDraftRecipe((current) =>
      withRecipeInputs(current, appendPickerSelection(current.inputs, asset, role)),
    );
  }, []);

  const handleUseOutputAsReference = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      const versionId = output.mediaVersionId;
      if (!versionId) return;
      const role = inferReferenceRole(output.mediaKind ?? request.modality);
      setDraftRecipe((current) =>
        withRecipeInputs(
          current,
          appendPickerSelection(
            current.inputs,
            { id: versionId, mediaType: output.mediaKind ?? request.modality },
            role,
          ),
        ),
      );
    },
    [],
  );

  // T037: "archive to project" from a candidate card lands the version in the
  // inspector — the session tab lists the thread's outputs as versions.
  const handleArchiveCandidate = useCallback((output: TimelineOutputView) => {
    const versionId = output.mediaVersionId;
    if (!versionId) return;
    setInspectorVersionId(versionId);
    setPickerTab("session");
    // A new inspection target restarts the archive flow from scratch.
    setArchiveProjectId(null);
    setArchivePreview(null);
    setArchiveError(false);
    // 20260912: the inspector is an overlay drawer at every tier now.
    openDrawer("assets", true);
  }, []);

  // T-E04-F05-019: variant/extend/regenerate derive actions from a candidate
  // card — each creates a new generation request linked to the source via
  // parentRequestId and sourceCandidateId (D-011 lineage). The outcome is
  // reported through the Feedback owner (F-019), not a page banner.
  const handleDeriveAction = useCallback(
    async (
      output: TimelineOutputView,
      _request: TimelineRequestView,
      operation: DeriveOperation,
    ) => {
      const candidateId = output.mediaVersionId ?? output.id;
      if (!candidateId) return;
      try {
        // One fresh idempotency key per user action: a retried POST replays
        // the same request/task instead of executing twice (D-002).
        const clientRequestId = `derive-${operation}-${crypto.randomUUID()}`;
        const result = await createDerivation({
          sourceCandidateId: candidateId,
          operation,
          clientRequestId,
        });
        // Refresh the timeline to show the new derived request.
        void queryClient.invalidateQueries({
          queryKey: ["creationTimeline", result.threadId],
        });
        useFeedbackStore.getState().notify({
          tone: "success",
          message: t.creationTimelineDeriveCreated,
          mergeKey: "creation-derive",
        });
      } catch (err) {
        notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "creation-derive");
      }
    },
    [queryClient, t],
  );

  const handleVariant = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "variant");
    },
    [handleDeriveAction],
  );

  const handleExtend = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "extend");
    },
    [handleDeriveAction],
  );

  const handleRegenerate = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "regenerate");
    },
    [handleDeriveAction],
  );

  // --- C-008 archive preview/commit (T-E06-F08-038) --------------------------
  const handleArchivePreview = useCallback(async (versionId: string, projectId: string) => {
    setArchivePending(true);
    setArchiveError(false);
    setArchivePreview(null);
    try {
      setArchivePreview(await previewMediaArchive(versionId, projectId));
    } catch {
      setArchiveError(true);
    } finally {
      setArchivePending(false);
    }
  }, []);

  const handleArchiveConfirm = useCallback(
    async (versionId: string, projectId: string) => {
      setArchivePending(true);
      setArchiveError(false);
      try {
        await commitMediaArchive(versionId, projectId);
        setArchivePreview(null);
        // The version's memberships changed — refresh the loaded asset pages.
        queryClient.invalidateQueries({ queryKey: ["creationAssets"] });
      } catch {
        setArchiveError(true);
      } finally {
        setArchivePending(false);
      }
    },
    [queryClient],
  );

  /**
   * F-015: the scope-aware upload entry. The composer reports the picked files;
   * this handler posts them to `/api/creation/assets/upload` with the DRAFT's
   * scope (the server re-resolves user + scope and rejects foreign projects), and
   * every stored version is appended to the draft as a reference through the
   * picker model's dedupe/renumber rules. Per-file rejections and whole-request
   * failures are reported through the Feedback owner (D-009) — the draft and its
   * existing references survive a failed upload untouched.
   */
  const handleUploadFiles = useCallback(
    async (files: FileList | null) => {
      const selected = files ? Array.from(files) : [];
      if (selected.length === 0) return;
      setUploadPending(true);
      try {
        const versions = await uploadCreationAssets({ scope: draftScope, files: selected });
        const stored = versions.filter(isUploadedVersion);
        if (stored.length > 0) {
          setDraftRecipe((current) =>
            withRecipeInputs(
              current,
              stored.reduce(
                (inputs, version) =>
                  appendPickerSelection(
                    inputs,
                    { id: version.id, mediaType: version.type },
                    inferReferenceRole(version.mediaKind),
                  ),
                current.inputs,
              ),
            ),
          );
        }
        for (const result of versions) {
          if (isUploadedVersion(result)) continue;
          useFeedbackStore.getState().notify({
            tone: "error",
            message: interpolateMessage(t.creationHomeUploadFileRejected, { name: result.name }),
            mergeKey: "creation-upload",
          });
        }
      } catch {
        notifyHomeOperationError(t.creationHomeUploadFailed, "creation-upload");
      } finally {
        setUploadPending(false);
      }
    },
    [draftScope, t],
  );

  /**
   * F-017: download a candidate through the same authorized media entry the
   * preview uses — the shared download command, never a raw storage path.
   */
  const handleDownload = useCallback((output: TimelineOutputView) => {
    if (!output.mediaVersionId) return;
    triggerMediaVersionDownload(
      output.mediaVersionId,
      candidateDownloadFilename({
        mediaKind: output.mediaKind,
        ordinal: output.ordinal,
        mediaVersionId: output.mediaVersionId,
      }),
    );
  }, []);

  // D-012: the central slot keeps accepting `children` (custom content wins
  // over the default workspace wiring below). The composer is framed with the
  // card's square quick actions (upload / reference, 20260912) — they open the
  // asset drawer on the matching tab; the composer keeps its props contract.
  const openAssetsDrawer = useCallback((tab: AssetPickerTab) => {
    setPickerTab(tab);
    setArchivePreview(null);
    openDrawer("assets", true);
  }, []);

  const centralContent = children ?? (
    <CreationWorkspace
      restorePhase="ready"
      activeThreadId={activeThreadId}
      composer={
        <div className="creation-composer-frame">
          <div className="creation-composer-actions">
            <button
              type="button"
              className="creation-composer-action"
              aria-label={t.creationHomeUploadAsset}
              title={t.creationHomeUploadAsset}
              onClick={() => openAssetsDrawer("upload")}
            >
              <Upload size={17} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="creation-composer-action"
              aria-label={t.creationHomeAddReference}
              title={t.creationHomeAddReference}
              onClick={() => openAssetsDrawer("private")}
            >
              <AtSign size={17} aria-hidden="true" />
            </button>
          </div>
          <GenerationComposer
            recipe={draftRecipe}
            onRecipeChange={setDraftRecipe}
            capability={composerCapability}
            remoteConflicts={[...validateConflicts, ...submitConflicts]}
            submitPending={submitPending}
            submitError={submitError}
            onValidateRequest={handleValidateRequest}
            onSubmit={submitDraft}
            onUpload={handleUploadFiles}
            uploadPending={uploadPending}
          />
        </div>
      }
      scopeShelf={
        <CreationScopeShelf
          committed={false}
          selectedScope={draftScope}
          projects={scopeProjects}
          onScopeChange={setDraftScope}
          onCreateProject={() => router.push("/projects")}
        />
      }
      scopeChip={
        activeScope ? (
          <CreationScopeShelf committed selectedScope={activeScope} projects={scopeProjects} />
        ) : undefined
      }
      timeline={
        // T-E06-F07-037: real request digests; candidate outputs render from
        // rows once the outputs read endpoint lands (aggregation ready).
        <CreationTimeline
          requests={timelineRequests}
          hasMore={timelineQuery.hasNextPage ?? false}
          loadMorePending={timelineQuery.isFetchingNextPage}
          onLoadMore={() => void timelineQuery.fetchNextPage().catch(() => {})}
          onDownload={handleDownload}
          onUseAsReference={handleUseOutputAsReference}
          onArchive={handleArchiveCandidate}
          onVariant={handleVariant}
          onExtend={handleExtend}
          onRegenerate={handleRegenerate}
        />
      }
    />
  );

  // T-E06-F08-038: when the page does not inject an inspector, the shell
  // composes the default inspector with the asset picker (D-012 tree).
  const inspectorContent = inspector ?? (
    <CreationAssetInspector
      version={inspectorVersion}
      availableProjects={pickerProjects}
      selectedProjectId={archiveProjectId}
      onProjectChange={setArchiveProjectId}
      preview={archivePreview}
      previewPending={archivePending}
      commitPending={archivePending}
      archiveError={archiveError}
      onArchivePreview={handleArchivePreview}
      onArchiveConfirm={handleArchiveConfirm}
      picker={
        <AssetPicker
          tab={pickerTab}
          onTabChange={(tab) => {
            setPickerTab(tab);
            setArchivePreview(null);
          }}
          items={pickerItems}
          loading={assetsQuery.isPending}
          hasMore={assetsQuery.hasNextPage ?? false}
          loadMorePending={assetsQuery.isFetchingNextPage}
          onLoadMore={() => void assetsQuery.fetchNextPage().catch(() => {})}
          threadId={activeThreadId}
          availableProjects={pickerProjects}
          selectedProjectId={pickerProjectId}
          onProjectChange={(projectId) => {
            setPickerProjectId(projectId);
            setArchivePreview(null);
          }}
          selectedKeys={pickerSelectedKeys}
          onAddToReferences={handleAddToReferences}
          onUpload={handleUploadFiles}
          uploadPending={uploadPending}
        />
      }
    />
  );

  // 20260912 修正: the session rail keeps the D-011 persistent geometry
  // (drawer below 768); the asset inspector is an overlay slide-over at
  // every tier, so its visibility is purely drawer-driven.
  const railMode = resolveRailMode(tier);
  const railVisible = railMode === "persistent" || drawers.historyOpen;
  const inspectorVisible = drawers.assetsOpen;
  const scrimVisible =
    (tier === "tablet" || tier === "mobile") && (drawers.historyOpen || drawers.assetsOpen);

  // D-014 (UI-06): in scrim (drawer) mode the open panel receives focus, the
  // background becomes inert (Tab is thereby circled by the browser), and
  // closing restores focus to the trigger. Desktop persistent panels never
  // take focus or block the main area.
  const railDrawerRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null);
  const prevScrimVisibleRef = useRef(false);
  useEffect(() => {
    if (scrimVisible && !prevScrimVisibleRef.current) {
      lastDrawerTriggerRef.current = document.activeElement as HTMLElement | null;
      const target =
        drawers.historyOpen && railMode === "drawer" ? railDrawerRef.current : inspectorRef.current;
      target?.focus();
    }
    if (!scrimVisible && prevScrimVisibleRef.current) {
      lastDrawerTriggerRef.current?.focus();
      lastDrawerTriggerRef.current = null;
    }
    prevScrimVisibleRef.current = scrimVisible;
  }, [scrimVisible, drawers.historyOpen, railMode]);

  /** D-011 drawer mutual exclusion lives in the model; the shell owns state. */
  function openDrawer(drawer: DrawerId, open: boolean) {
    setDrawers((current) => resolveExclusiveDrawer(current, drawer, open));
  }

  function toggleInspector() {
    // The inspector is overlay-only now — the top-bar toggle just opens or
    // closes the slide-over drawer.
    openDrawer("assets", !drawers.assetsOpen);
  }

  const inspectorToggleLabel = drawers.assetsOpen
    ? t.creationHomeCloseAssets
    : t.creationHomeOpenAssets;

  if (me.isError) {
    // F-019: an identity failure is a standard full-page state, not a
    // home-local banner with hand-picked colors (D-014/D-010 tokens + a real
    // retry), and no user-scoped request is allowed to keep running behind it.
    return (
      <ErrorPage
        title={t.error_title}
        message={t.errNetwork}
        onRetry={() => void me.refetch()}
        retryLabel={t.error_retry}
        goHomeLabel={t.error_go_home}
        refreshLabel={t.error_refresh}
        detailsLabel={t.error_details}
      />
    );
  }

  return (
    <div
      className="creation-shell"
      data-tier={tier}
      data-rail-drawer={drawers.historyOpen ? "true" : "false"}
      data-inspector-open={drawers.assetsOpen ? "true" : "false"}
      onKeyDown={(event) => {
        // D-010: Escape closes whichever drawer is open (keyboard journey).
        if (event.key === "Escape") setDrawers({ historyOpen: false, assetsOpen: false });
      }}
    >
      <header className="creation-topbar" inert={scrimVisible || undefined}>
        {hasRailToggle(tier) && (
          <button
            type="button"
            className="creation-icon-btn"
            aria-label={
              drawers.historyOpen ? t.creationHomeCloseHistory : t.creationHomeOpenHistory
            }
            aria-expanded={drawers.historyOpen}
            onClick={() => openDrawer("history", !drawers.historyOpen)}
          >
            <PanelLeft size={18} aria-hidden="true" />
          </button>
        )}
        <span className="creation-topbar-title">{t.appName}</span>
        <div className="ml-auto flex items-center gap-3">
          <button
            type="button"
            className="creation-icon-btn"
            aria-label={inspectorToggleLabel}
            aria-expanded={drawers.assetsOpen}
            onClick={toggleInspector}
          >
            <PanelRight size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Grid row 2, column 1: the persistent session rail must precede the
          center main — auto-placement fills columns in DOM order (D-011). */}
      <AppSidebar
        layout="container"
        className="creation-rail"
        ariaLabel={t.creationHomeSessionRail}
        ariaHidden={!railVisible}
        inert={!railVisible}
        panelRef={railDrawerRef}
        brand={
          <div className="space-y-1">
            <Link href="/" className="block truncate text-sm font-semibold text-white">
              {t.appName}
            </Link>
            <Link href="/projects" className="btn-ghost min-h-9 w-full justify-start px-2 text-xs">
              {t.projects}
            </Link>
          </div>
        }
        primaryAction={<CreationSessionPrimaryAction onNewThread={startNewDraft} pending={false} />}
        search={<CreationSessionSearch query={searchQuery} onQueryChange={setSearchQuery} />}
        navigation={
          <CreationSessionRail
            hideHeader
            items={railItems}
            query={searchQuery}
            onQueryChange={setSearchQuery}
            activeThreadId={activeThreadId}
            onSelectThread={openThread}
            onNewThread={startNewDraft}
            newThreadPending={false}
            onRenameThread={(threadId, title) => renameThread.mutate({ id: threadId, title })}
            onToggleFavorite={(threadId, favorite) =>
              favoriteThread.mutate({ id: threadId, favorite })
            }
            pendingDeleteId={pendingDeleteId}
            onDeleteRequest={setPendingDeleteId}
            onDeleteConfirm={(threadId) => deleteThread.mutate(threadId)}
            onDeleteCancel={() => setPendingDeleteId(null)}
            deletePending={deleteThread.isPending}
            hasMore={threadsQuery.hasNextPage ?? false}
            loadMorePending={threadsQuery.isFetchingNextPage}
            onLoadMore={() => void threadsQuery.fetchNextPage().catch(() => {})}
            loadError={threadsQuery.isError}
            onRetryLoad={() => void threadsQuery.refetch()}
          />
        }
        status={<ConnectionStatusLight />}
        account={<AccountDock />}
      />

      {/* Grid row 2, column 2 (>=768): hero + composer / timeline. */}
      <main className="creation-center" inert={scrimVisible || undefined}>
        <div className="creation-center-inner">{centralContent}</div>
      </main>

      <aside
        ref={inspectorRef}
        tabIndex={-1}
        className="creation-inspector"
        aria-label={t.creationHomeAssetInspector}
        aria-hidden={!inspectorVisible}
        inert={!inspectorVisible}
      >
        {inspectorContent}
      </aside>

      {scrimVisible && (
        <>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: aria-hidden backdrop; keyboard users close drawers with Escape or the icon rail toggles */}
          <div
            className="creation-scrim"
            aria-hidden="true"
            onClick={() => setDrawers({ historyOpen: false, assetsOpen: false })}
          />
        </>
      )}
    </div>
  );
}
