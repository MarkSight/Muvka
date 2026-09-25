"use client";

import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { CollapsibleSearch } from "@/components/shell/CollapsibleSearch";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import {
  type ProjectListIntent,
  type ProjectSummaryDto,
  invalidateProjectSummaries,
  parseProjectListIntent,
  projectSummariesQueryOptions,
} from "@/lib/client/projects";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ScenarioSummaryDto,
  scenarioDisplayDescription,
  scenarioDisplayName,
  summaryDisplay,
} from "@/lib/scenarios/display";
import { DEFAULT_ENTRY_STAGE_ID, DEFAULT_SCENARIO_ID } from "@/lib/scenarios/registry";
import { DEFAULT_PROMO_PURPOSE, PromoPurposeSchema, scenarioSourceKind } from "@markartland/shared";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
  calculateVideoDimensions,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Home, LogOut, Plus, RotateCcw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactElement,
  cloneElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * D-007/D-016: the page renders the shared project summaries DTO â€” the narrow
 * page-local `Project` copy was removed so `["projects"]` has one owner.
 */
type Project = ProjectSummaryDto;

type MediaKind = "image" | "video" | "audio";

interface DeletionPreview {
  projectId: string;
  mode: "trash" | "purge";
  deletedAt: number;
  media: Record<MediaKind, { count: number; bytes: number; missingCount: number }>;
}

const PROMO_ASPECT_OPTIONS = ["16:9", "9:16"] as const;
const PROMO_LOCALE_OPTIONS = ["zh", "en"] as const;
type PromoAspect = (typeof PROMO_ASPECT_OPTIONS)[number];
type PromoLocale = (typeof PROMO_LOCALE_OPTIONS)[number];

export type ProjectCreateDefaults = {
  episodeCount: number;
  episodeDurationSec: number;
  videoRatio: string;
  aspectSet: PromoAspect[];
  localeSet: PromoLocale[];
  promoPurpose: typeof DEFAULT_PROMO_PURPOSE;
};

const COMIC_DRAMA_CREATE_DEFAULTS = {
  episodeCount: 60,
  episodeDurationSec: 90,
  videoRatio: DEFAULT_VIDEO_RATIO,
  aspectSet: ["9:16"],
  localeSet: ["en"],
  promoPurpose: DEFAULT_PROMO_PURPOSE,
} satisfies Omit<ProjectCreateDefaults, "aspectSet" | "localeSet"> & {
  aspectSet: readonly [PromoAspect];
  localeSet: readonly [PromoLocale];
};

const GAME_PROMO_CREATE_DEFAULTS = {
  episodeCount: 12,
  episodeDurationSec: 30,
  videoRatio: "16:9",
  aspectSet: PROMO_ASPECT_OPTIONS,
  localeSet: PROMO_LOCALE_OPTIONS,
  promoPurpose: DEFAULT_PROMO_PURPOSE,
} satisfies Omit<ProjectCreateDefaults, "aspectSet" | "localeSet"> & {
  aspectSet: readonly [PromoAspect, PromoAspect];
  localeSet: readonly [PromoLocale, PromoLocale];
};

function getProjectCreateDefaults(projectType: string): ProjectCreateDefaults {
  const defaults =
    projectType === "game_promo" ? GAME_PROMO_CREATE_DEFAULTS : COMIC_DRAMA_CREATE_DEFAULTS;
  return {
    ...defaults,
    aspectSet: [...defaults.aspectSet],
    localeSet: [...defaults.localeSet],
  };
}

function ProjectsPage() {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [projectType, setProjectType] = useState(DEFAULT_SCENARIO_ID);
  const [name, setName] = useState("");
  const [intro, setIntro] = useState("");
  const [genre, setGenre] = useState<(typeof PROJECT_GENRE_OPTIONS)[number]>(
    PROJECT_GENRE_OPTIONS[0],
  );
  const [artStyle, setArtStyle] = useState<(typeof PROJECT_ART_STYLE_OPTIONS)[number]>(
    PROJECT_ART_STYLE_OPTIONS[0],
  );
  const initialCreateDefaults = getProjectCreateDefaults(DEFAULT_SCENARIO_ID);
  const [episodeCount, setEpisodeCount] = useState(initialCreateDefaults.episodeCount);
  const [episodeDurationSec, setEpisodeDurationSec] = useState(
    initialCreateDefaults.episodeDurationSec,
  );
  const [videoRatio, setVideoRatio] = useState(initialCreateDefaults.videoRatio);
  const [imageQuality, setImageQuality] = useState(DEFAULT_RESOLUTION);
  const [promoPurpose, setPromoPurpose] = useState(DEFAULT_PROMO_PURPOSE);
  const [aspectSet, setAspectSet] = useState<PromoAspect[]>(initialCreateDefaults.aspectSet);
  const [localeSet, setLocaleSet] = useState<PromoLocale[]>(initialCreateDefaults.localeSet);
  const [deleteProject, setDeleteProject] = useState<Project | null>(null);
  const [deletePreview, setDeletePreview] = useState<DeletionPreview | null>(null);
  const [deleteMode, setDeleteMode] = useState<"trash" | "purge">("trash");
  const [selectedMediaKinds, setSelectedMediaKinds] = useState<MediaKind[]>([]);
  const [releasedBytes, setReleasedBytes] = useState<number | null>(null);
  // D-011: delete-preview request identity + loading/error state. The preview
  // is always bound to the dialog's project; stale/late responses are dropped.
  const previewRequestRef = useRef(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // D-008/F-010: the projects page is the intent CONSUMER. The home shelf only
  // emits `projectListHref({mode})`; the intent itself is parsed by the shared
  // projects owner so both sides agree on `?q=` / `?search=1` / `?create=1`.
  const [intent, setIntent] = useState<ProjectListIntent>({ mode: "browse", query: "" });
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  // D-005/D-016: identity comes from the single current-user owner â€” the page
  // no longer declares its own `["me"]` query with a narrowed user DTO.
  const me = useCurrentUser();

  useEffect(() => {
    if (me.data && !me.data.user) router.push("/login");
  }, [me.data, router]);

  // Applied on mount (not during render) so the first client render matches the
  // server HTML â€” `/projects` has no Suspense boundary for useSearchParams.
  useEffect(() => {
    const parsed = parseProjectListIntent(window.location.search);
    setIntent(parsed);
    if (parsed.mode === "create") setShowCreate(true);
    if (parsed.query) setSearchQuery(parsed.query);
  }, []);

  // `?search=1` / `?q=â€¦` mean "the search field is the focus target".
  useEffect(() => {
    if (intent.mode === "search") searchInputRef.current?.focus();
  }, [intent]);

  // D-007/D-016: one cache entry for /api/projects, shared with the home shelf.
  const projects = useQuery({
    ...projectSummariesQueryOptions(),
    enabled: !!me.data?.user,
  });

  // Admin-configured scenario list. Published+available scenarios are creatable;
  // unpublished objectized templates are visible as locked previews only.
  const scenarios = useQuery({
    queryKey: ["scenarios"],
    queryFn: () => api<{ scenarios: ScenarioSummaryDto[] }>("/api/scenarios"),
    enabled: !!me.data?.user,
  });
  const publishedScenarios = useMemo(
    () => (scenarios.data?.scenarios ?? []).filter((s) => s.published),
    [scenarios.data?.scenarios],
  );
  const selectable = useMemo(
    () => publishedScenarios.filter((s) => s.available),
    [publishedScenarios],
  );
  const templateScenarios = useMemo(
    () => (scenarios.data?.scenarios ?? []).filter((s) => !s.published && s.available),
    [scenarios.data?.scenarios],
  );

  // Keep the selection valid as the list loads/changes: prefer comic_drama,
  // otherwise the first selectable scenario (D12: none â†’ create stays blocked).
  useEffect(() => {
    if (!scenarios.data) return;
    if (selectable.some((s) => s.id === projectType)) return;
    const fallback = selectable.find((s) => s.id === DEFAULT_SCENARIO_ID) ?? selectable[0];
    if (fallback) setProjectType(fallback.id);
  }, [scenarios.data, selectable, projectType]);

  useEffect(() => {
    const defaults = getProjectCreateDefaults(projectType);
    setEpisodeCount(defaults.episodeCount);
    setEpisodeDurationSec(defaults.episodeDurationSec);
    setVideoRatio(defaults.videoRatio);
    setAspectSet(defaults.aspectSet);
    setLocaleSet(defaults.localeSet);
    setPromoPurpose(defaults.promoPurpose);
  }, [projectType]);

  /**
   * A brief-sourced scenario has no source novel to adapt: the project brief is
   * the material its first planning document is generated from, so an empty
   * brief would create a project that cannot generate anything. The server
   * enforces this too (`project_brief_required`); blocking here just avoids
   * handing the user a dead project.
   */
  const selectedScenario = useMemo(
    () => scenarios.data?.scenarios.find((s) => s.id === projectType),
    [scenarios.data?.scenarios, projectType],
  );
  const briefRequired = selectedScenario ? scenarioSourceKind(selectedScenario) === "brief" : false;

  /**
   * D-008/F-010: the `?q=` intent filters the loaded list. This is a display
   * filter over the shared `/api/projects` read model â€” it does not create a
   * second query, and clearing the field restores the full list.
   */
  const visibleProjects = useMemo(() => {
    const rows = projects.data?.projects ?? [];
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((project) => project.name.toLowerCase().includes(needle));
  }, [projects.data?.projects, searchQuery]);

  /** Landing stage for a project's scenario (deleted/custom types â†’ novel). */
  const entryStageFor = (type: string): string =>
    scenarios.data?.scenarios.find((s) => s.id === type)?.entryStage ?? DEFAULT_ENTRY_STAGE_ID;

  const createProject = useMutation({
    mutationFn: () =>
      api<{ project: Project }>("/api/projects", {
        method: "POST",
        json: {
          name,
          projectType,
          intro,
          genre,
          artStyle,
          episodeCount,
          episodeDurationSec,
          videoRatio,
          imageQuality,
          promoPurpose,
        },
      }),
    onSuccess: (data) => {
      void invalidateProjectSummaries(queryClient);
      setShowCreate(false);
      setProjectType(DEFAULT_SCENARIO_ID);
      setName("");
      setIntro("");
      setGenre(PROJECT_GENRE_OPTIONS[0]);
      setArtStyle(PROJECT_ART_STYLE_OPTIONS[0]);
      setEpisodeCount(60);
      setEpisodeDurationSec(90);
      setVideoRatio(DEFAULT_VIDEO_RATIO);
      setImageQuality(DEFAULT_RESOLUTION);
      setPromoPurpose(DEFAULT_PROMO_PURPOSE);
      setAspectSet(getProjectCreateDefaults(DEFAULT_SCENARIO_ID).aspectSet);
      setLocaleSet(getProjectCreateDefaults(DEFAULT_SCENARIO_ID).localeSet);
      router.push(`/p/${data.project.id}/${entryStageFor(data.project.projectType)}`);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-create" });
    },
  });

  const trashProject = useMutation({
    mutationFn: (input: { projectId: string; mediaKinds: MediaKind[] }) =>
      api(`/api/projects/${input.projectId}/trash`, {
        method: "POST",
        json: { mediaKinds: input.mediaKinds },
      }),
    onSuccess: () => {
      void invalidateProjectSummaries(queryClient);
      closeDeleteDialog();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToTrashProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-trash" });
    },
  });

  const purgeProject = useMutation({
    mutationFn: (input: { projectId: string; mediaKinds: MediaKind[] }) =>
      api<{ releasedBytes: number }>(`/api/projects/${input.projectId}`, {
        method: "DELETE",
        json: { mediaKinds: input.mediaKinds },
      }),
    onSuccess: (data) => {
      setReleasedBytes(data.releasedBytes);
      void invalidateProjectSummaries(queryClient);
      setDeleteProject(null);
      setDeletePreview(null);
      setSelectedMediaKinds([]);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToPurgeProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-purge" });
    },
  });

  const restoreProject = useMutation({
    mutationFn: (projectId: string) =>
      api(`/api/projects/${projectId}/restore`, {
        method: "POST",
      }),
    onSuccess: () => invalidateProjectSummaries(queryClient),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToRestoreProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-restore" });
    },
  });

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api("/api/auth/logout", { method: "POST" });
      router.push("/login");
    } finally {
      setLoggingOut(false);
    }
  }

  async function openDeleteDialog(project: Project, mode: "trash" | "purge" = "trash") {
    setDeleteProject(project);
    setDeletePreview(null);
    setDeleteMode(mode);
    setReleasedBytes(null);
    setSelectedMediaKinds([]);
    setPreviewError(false);
    setPreviewLoading(true);
    // D-011: every dialog open owns a request identity. A slow response for a
    // project whose dialog was closed or replaced can never fill another
    // project's dialog â€” stale responses are dropped, and a failed preview
    // shows a retry instead of an eternal loading state.
    const requestId = ++previewRequestRef.current;
    try {
      const preview = await api<DeletionPreview>(`/api/projects/${project.id}/deletion-preview`);
      if (previewRequestRef.current !== requestId) return;
      setDeletePreview(preview);
      setSelectedMediaKinds(
        (Object.entries(preview.media) as [MediaKind, DeletionPreview["media"][MediaKind]][])
          .filter(([, summary]) => summary.count > 0)
          .map(([kind]) => kind),
      );
    } catch {
      if (previewRequestRef.current !== requestId) return;
      setPreviewError(true);
    } finally {
      if (previewRequestRef.current === requestId) setPreviewLoading(false);
    }
  }

  function closeDeleteDialog() {
    // Invalidate any in-flight preview request for this dialog (D-011).
    previewRequestRef.current += 1;
    setDeleteProject(null);
    setDeletePreview(null);
    setSelectedMediaKinds([]);
    setReleasedBytes(null);
    setDeleteMode("trash");
    setPreviewError(false);
    setPreviewLoading(false);
  }

  function retryDeletePreview() {
    if (deleteProject) void openDeleteDialog(deleteProject, deleteMode);
  }

  function updateAspectSet(aspect: PromoAspect, checked: boolean) {
    const next = checked
      ? [...new Set([...aspectSet, aspect])]
      : aspectSet.filter((value) => value !== aspect);
    if (next.length === 0) return;
    setAspectSet(next);
    setVideoRatio(next[0] ?? DEFAULT_VIDEO_RATIO);
  }

  function updateLocaleSet(locale: PromoLocale, checked: boolean) {
    const next = checked
      ? [...new Set([...localeSet, locale])]
      : localeSet.filter((value) => value !== locale);
    if (next.length === 0) return;
    setLocaleSet(next);
  }

  function toggleMediaKind(kind: MediaKind) {
    setSelectedMediaKinds((current) =>
      current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind],
    );
  }

  function confirmDelete() {
    if (!deleteProject) return;
    if (deleteMode === "trash") {
      trashProject.mutate({ projectId: deleteProject.id, mediaKinds: selectedMediaKinds });
    } else {
      purgeProject.mutate({ projectId: deleteProject.id, mediaKinds: selectedMediaKinds });
    }
  }

  return (
    <div className="flex h-screen overflow-hidden">
      {/* Viewport sizing, not "container": this shell is a flex row (like
          /p/[projectId]/layout.tsx), and container sizing is `w-full
          shrink-0` â€” in a flex row that makes the rail consume the whole
          viewport and pushes <main> off-screen. Container sizing is only for
          grid-owned rails such as the creation home's .creation-rail. */}
      <AppSidebar
        ariaLabel={t.appName}
        brand={
          <Link
            href="/"
            className="sidebar-item flex items-center gap-2 px-2 text-sm font-medium text-fg-heading"
            title={t.appName}
            aria-label={t.appName}
          >
            <Home size={16} aria-hidden="true" />
            <span data-rail-collapsible>{t.appName}</span>
          </Link>
        }
        primaryAction={
          <button
            type="button"
            className="sidebar-item btn w-full gap-2"
            onClick={() => setShowCreate(true)}
            title={t.newProject}
            aria-label={t.newProject}
          >
            <Plus size={15} aria-hidden="true" />
            <span data-rail-collapsible>{t.newProject}</span>
          </button>
        }
        search={
          <CollapsibleSearch label={t.projectsSearchPlaceholder}>
            <div className="space-y-2">
              {/* D-008/F-010: the `search` slot hosts the project filter â€” this
                is the focus target of the home shelf's `search` intent. */}
              <input
                ref={searchInputRef}
                className="input min-h-9 w-full text-xs"
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t.projectsSearchPlaceholder}
                aria-label={t.projectsSearchPlaceholder}
                data-testid="projects-search"
              />
              <Link href="/" className="btn-ghost min-h-9 w-full justify-start px-2 text-xs">
                {t.creationHomeBackToCreate}
              </Link>
            </div>
          </CollapsibleSearch>
        }
        navigation={
          <p className="px-2 text-xs text-zinc-500" data-rail-collapsible>
            {t.projects}
          </p>
        }
        status={
          me.isError ? (
            <div className="rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-2 text-xs text-status-danger-fg">
              {t.errNetwork}
            </div>
          ) : null
        }
        account={<AccountDock />}
      />
      <main className="min-w-0 flex-1 overflow-y-auto p-4 md:p-8">
        <div className="mx-auto max-w-4xl space-y-6">
          <header className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-20 font-medium text-white">{t.projects}</h1>
            <div className="flex flex-wrap gap-2">
              {/* D-001: the project list is no longer the app entry; the creation
                  home lives at `/` and this page must stay reachable from it. */}
              <Link href="/" className="btn-ghost">
                {t.creationHomeBackToCreate}
              </Link>
              <button type="button" className="btn" onClick={() => setShowCreate(true)}>
                {t.newProject}
              </button>
              <button type="button" className="btn-ghost" onClick={logout} disabled={loggingOut}>
                {t.logout}
              </button>
            </div>
          </header>

          {me.isError && (
            <div className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-sm text-status-danger-fg">
              <div>{t.errNetwork}</div>
              <button type="button" className="btn-ghost mt-2" onClick={() => void me.refetch()}>
                {t.retry}
              </button>
            </div>
          )}

          {showCreate && (
            <div className="panel space-y-3 p-4">
              <div className="space-y-1">
                <span className="text-xs text-zinc-400">{t.scenarioLabel}</span>
                <div className="grid grid-cols-3 gap-2">
                  {publishedScenarios.map((scenario) => {
                    const selected = projectType === scenario.id;
                    const display = summaryDisplay(scenario);
                    return (
                      <button
                        type="button"
                        key={scenario.id}
                        disabled={!scenario.available}
                        onClick={() => setProjectType(scenario.id)}
                        className={`rounded-xl border p-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
                          selected
                            ? "border-accent bg-accent-soft text-white"
                            : "border-line text-zinc-300 hover:border-accent"
                        }`}
                      >
                        <span className="block font-medium">
                          {scenarioDisplayName(display, t as Record<string, string>)}
                        </span>
                        <span className="mt-0.5 block text-11 text-zinc-500">
                          {scenario.available
                            ? scenarioDisplayDescription(display, t as Record<string, string>)
                            : t.comingSoon}
                        </span>
                      </button>
                    );
                  })}
                  {scenarios.data && selectable.length === 0 && (
                    <p className="col-span-3 text-xs text-zinc-500">{t.noScenarioAvailable}</p>
                  )}
                </div>
                {templateScenarios.length > 0 && (
                  <div className="space-y-1 pt-2">
                    <span className="text-xs text-zinc-500">
                      {(t as Record<string, string | undefined>).scenarioTemplates ??
                        t.scenarioTemplates}
                    </span>
                    <div className="grid grid-cols-3 gap-2">
                      {templateScenarios.map((scenario) => {
                        const display = summaryDisplay(scenario);
                        return (
                          <button
                            type="button"
                            key={scenario.id}
                            disabled
                            className="rounded-xl border border-line p-2 text-left text-xs opacity-60"
                          >
                            <span className="block font-medium text-zinc-300">
                              {scenarioDisplayName(display, t as Record<string, string>)}
                            </span>
                            <span className="mt-0.5 block text-11 text-zinc-500">
                              {(t as Record<string, string | undefined>).scenarioTemplateLocked ??
                                t.scenarioTemplateLocked}{" "}
                              Â· {scenario.objectGraph.objects.length} objects Â·{" "}
                              {scenario.stageGraph.nodes.length} nodes
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
              <Field label={t.projectName}>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label={briefRequired ? `${t.projectIntro} *` : t.projectIntro}>
                <textarea
                  className="input min-h-24 resize-y"
                  value={intro}
                  onChange={(e) => setIntro(e.target.value)}
                />
              </Field>
              {briefRequired && (
                <p className="-mt-2 text-xs text-zinc-500">{t.projectBriefRequired}</p>
              )}
              <div className="flex gap-3">
                <Field label={t.genre}>
                  <select
                    className="input"
                    value={genre}
                    onChange={(e) => setGenre(e.target.value as typeof genre)}
                  >
                    {PROJECT_GENRE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {t[`genre_${option}` as keyof typeof t]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t.artStyle}>
                  <select
                    className="input"
                    value={artStyle}
                    onChange={(e) => setArtStyle(e.target.value as typeof artStyle)}
                  >
                    {PROJECT_ART_STYLE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {t[`artStyle_${option}` as keyof typeof t]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Field label={projectType === "game_promo" ? t.promoPlanClipCount : t.episodeCount}>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    value={episodeCount}
                    onChange={(e) => setEpisodeCount(Number(e.target.value))}
                  />
                </Field>
                <Field
                  label={
                    projectType === "game_promo" ? t.promoDefaultClipDuration : t.episodeDurationSec
                  }
                >
                  <input
                    className="input"
                    type="number"
                    min={1}
                    value={episodeDurationSec}
                    onChange={(e) => setEpisodeDurationSec(Number(e.target.value))}
                  />
                </Field>
                <Field label={t.videoRatio}>
                  <select
                    className="input"
                    value={videoRatio}
                    onChange={(e) => setVideoRatio(e.target.value)}
                  >
                    {VIDEO_RATIO_OPTIONS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t.resolution}>
                  <select
                    className="input"
                    value={normalizeResolution(imageQuality)}
                    onChange={(e) => setImageQuality(e.target.value)}
                  >
                    {RESOLUTION_OPTIONS.map((q) => (
                      <option key={q} value={q}>
                        {q}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {projectType === "game_promo" && (
                <div className="flex gap-3">
                  <Field label={t.promoDefaultAspectSet}>
                    <div className="flex min-h-10 items-center gap-3 rounded-lg border border-line px-3">
                      {PROMO_ASPECT_OPTIONS.map((aspect) => (
                        <label key={aspect} className="inline-flex items-center gap-1.5 text-sm">
                          <input
                            type="checkbox"
                            checked={aspectSet.includes(aspect)}
                            disabled={aspectSet.length === 1 && aspectSet.includes(aspect)}
                            onChange={(event) => updateAspectSet(aspect, event.target.checked)}
                          />
                          {aspect}
                        </label>
                      ))}
                    </div>
                  </Field>
                  <Field label={t.promoDefaultLocales}>
                    <div className="flex min-h-10 items-center gap-3 rounded-lg border border-line px-3">
                      {PROMO_LOCALE_OPTIONS.map((locale) => (
                        <label key={locale} className="inline-flex items-center gap-1.5 text-sm">
                          <input
                            type="checkbox"
                            checked={localeSet.includes(locale)}
                            disabled={localeSet.length === 1 && localeSet.includes(locale)}
                            onChange={(event) => updateLocaleSet(locale, event.target.checked)}
                          />
                          {t[`promoLocale_${locale}` as keyof typeof t]}
                        </label>
                      ))}
                    </div>
                  </Field>
                </div>
              )}
              <p className="text-xs text-zinc-500">
                {t.outputSize}: {formatDimensions(videoRatio, imageQuality)}
              </p>
              {projectType === "game_promo" && (
                <Field label={t.promoPurpose}>
                  <div>
                    <select
                      className="input"
                      value={promoPurpose}
                      onChange={(e) => setPromoPurpose(e.target.value as typeof promoPurpose)}
                    >
                      {PromoPurposeSchema.options.map((purpose) => (
                        <option key={purpose} value={purpose}>
                          {t[`promoPurpose_${purpose}` as keyof typeof t]}
                        </option>
                      ))}
                    </select>
                    {promoPurpose === "official_trailer" && (
                      <span className="mt-1 block text-xs text-status-warning-fg">
                        {t.promoPurposeOfficialWarning}
                      </span>
                    )}
                  </div>
                </Field>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={
                    !name ||
                    (briefRequired && !intro.trim()) ||
                    createProject.isPending ||
                    !selectable.some((s) => s.id === projectType)
                  }
                  onClick={() => createProject.mutate()}
                >
                  {t.create}
                </button>
                <button type="button" className="btn-ghost" onClick={() => setShowCreate(false)}>
                  {t.cancel}
                </button>
              </div>
            </div>
          )}

          {releasedBytes !== null && (
            <div className="rounded-lg border border-status-success-border bg-status-success-soft px-3 py-2 text-sm text-status-success-fg">
              {t.projectReleasedSpace}: {formatBytes(releasedBytes)}
            </div>
          )}

          {(projects.data?.trashedProjects.length ?? 0) > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-zinc-300">{t.projectTrash}</h2>
              <div className="space-y-2 rounded-xl border border-line bg-panel/60 p-3">
                {projects.data?.trashedProjects.map((project) => (
                  <div key={project.id} className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-sm text-white">{project.name}</div>
                      <div className="text-xs text-zinc-500">{formatDate(project.deletedAt)}</div>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn-ghost inline-flex items-center gap-1"
                        disabled={restoreProject.isPending}
                        onClick={() => restoreProject.mutate(project.id)}
                      >
                        <RotateCcw size={14} />
                        {t.restore}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost inline-flex items-center gap-1 text-status-danger-fg"
                        onClick={() => openDeleteDialog(project, "purge")}
                      >
                        <Trash2 size={14} />
                        {t.deletePermanently}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {projects.isError && (
            // D-012: a failed list read is NOT an empty list â€” show the error
            // with retry instead of "no projects".
            <div
              className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-sm text-status-danger-fg"
              data-testid="projects-load-error"
              role="alert"
            >
              <div>{t.errNetwork}</div>
              <button
                type="button"
                className="btn-ghost mt-2"
                onClick={() => void projects.refetch()}
              >
                {t.retry}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {visibleProjects.map((project) => (
              <div key={project.id} className="panel relative p-0 text-left hover:border-accent">
                <Link
                  href={`/p/${project.id}/${entryStageFor(project.projectType)}`}
                  className="block p-4 pr-12"
                >
                  <h2 className="font-medium text-white">{project.name}</h2>
                  <p className="mt-1 text-sm text-zinc-400">
                    {project.genre || "â€”"} Â· {project.episodeCount} {t.episodes} Â·{" "}
                    {project.videoRatio ?? DEFAULT_VIDEO_RATIO}
                  </p>
                </Link>
                <button
                  type="button"
                  className="absolute right-2 top-2 inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 hover:bg-status-danger-soft hover:text-status-danger-fg"
                  aria-label={t.deleteProject}
                  title={t.deleteProject}
                  onClick={(event) => {
                    event.stopPropagation();
                    openDeleteDialog(project);
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
            {projects.data?.projects.length === 0 && (
              <p className="col-span-2 text-sm text-zinc-500">{t.empty}</p>
            )}
            {/* D-012: a filtered-empty list is NOT an empty account â€” the user
                still has projects, the search term just matched none. */}
            {(projects.data?.projects.length ?? 0) > 0 && visibleProjects.length === 0 && (
              <p className="col-span-2 text-sm text-zinc-500" data-testid="projects-search-empty">
                {t.projectsSearchEmpty}
              </p>
            )}
          </div>
        </div>
      </main>
      {deleteProject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--mal-overlay-modal)] p-4">
          <div className="w-full max-w-lg rounded-xl border border-line bg-panel p-4 shadow-modal">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-18 font-medium text-fg-heading">{t.deleteProject}</h2>
                <p className="mt-1 text-sm text-zinc-400">
                  {t.deleteProjectConfirm}: {deleteProject.name}
                </p>
              </div>
              <button
                type="button"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 hover:bg-hover hover:text-zinc-200"
                onClick={closeDeleteDialog}
                aria-label={t.cancel}
              >
                <X size={16} />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2">
              <button
                type="button"
                className={`rounded-lg border px-3 py-2 text-left text-sm ${
                  deleteMode === "trash"
                    ? "border-accent bg-accent-soft text-white"
                    : "border-line text-zinc-300"
                }`}
                onClick={() => setDeleteMode("trash")}
                disabled={deleteProject.deletedAt > 0}
              >
                {t.moveToTrash}
              </button>
              <button
                type="button"
                className={`rounded-lg border px-3 py-2 text-left text-sm ${
                  deleteMode === "purge"
                    ? "border-status-danger-border bg-status-danger-soft text-status-danger-fg"
                    : "border-line text-zinc-300"
                }`}
                onClick={() => setDeleteMode("purge")}
              >
                {t.deletePermanently}
              </button>
            </div>

            <div className="mt-4 space-y-2">
              <div className="text-sm font-medium text-zinc-200">{t.deleteMediaFiles}</div>
              {deleteMode === "trash" && (
                <div className="text-xs text-zinc-500">{t.mediaDeleteOnPermanentHint}</div>
              )}
              {!deletePreview && !previewError && previewLoading && (
                <div className="text-sm text-zinc-500">{t.loading}</div>
              )}
              {previewError && !deletePreview && (
                <div className="space-y-2">
                  <p
                    className="rounded-lg border border-status-warning-border bg-status-warning-soft px-3 py-2 text-sm text-status-warning-fg"
                    data-testid="delete-preview-error"
                    role="alert"
                  >
                    {t.workflowTodoUnavailable}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost px-3 py-1.5 text-xs"
                    data-testid="delete-preview-retry"
                    onClick={retryDeletePreview}
                  >
                    {t.retry}
                  </button>
                </div>
              )}
              {deletePreview &&
                (
                  Object.entries(deletePreview.media) as [
                    MediaKind,
                    DeletionPreview["media"][MediaKind],
                  ][]
                )
                  .filter(([, summary]) => summary.count > 0)
                  .map(([kind, summary]) => (
                    <label
                      key={kind}
                      className="flex items-center justify-between rounded-lg border border-line px-3 py-2 text-sm text-zinc-300"
                    >
                      <span>
                        {mediaKindLabel(t, kind)} Â· {summary.count} Â· {formatBytes(summary.bytes)}
                      </span>
                      <input
                        type="checkbox"
                        checked={selectedMediaKinds.includes(kind)}
                        onChange={() => toggleMediaKind(kind)}
                      />
                    </label>
                  ))}
              {deletePreview &&
                Object.values(deletePreview.media).every((summary) => summary.count === 0) && (
                  <div className="text-sm text-zinc-500">{t.noProjectMediaFiles}</div>
                )}
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={closeDeleteDialog}>
                {t.cancel}
              </button>
              <button
                type="button"
                className={deleteMode === "purge" ? "btn-danger" : "btn"}
                data-testid="delete-submit"
                disabled={
                  !deletePreview ||
                  trashProject.isPending ||
                  purgeProject.isPending ||
                  (deleteProject.deletedAt > 0 && deleteMode === "trash")
                }
                onClick={confirmDelete}
              >
                {deleteMode === "purge" ? t.deletePermanently : t.moveToTrash}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactElement<{ id?: string }> }) {
  const generatedId = useId();
  const controlId = children.props.id ?? generatedId;
  return (
    <label className="block flex-1 space-y-1" htmlFor={controlId}>
      <span className="text-xs text-zinc-400">{label}</span>
      {cloneElement(children, { id: controlId })}
    </label>
  );
}

function formatDimensions(ratio: string, resolution: string): string {
  const dimensions = calculateVideoDimensions(ratio, resolution);
  return `${dimensions.width} x ${dimensions.height}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatDate(value: number): string {
  return new Date(value).toLocaleString();
}

const MEDIA_KIND_LABEL_KEYS: Record<MediaKind, string> = {
  image: "cat_images",
  video: "cat_videos",
  audio: "cat_audio",
};

function mediaKindLabel(t: Record<string, string>, kind: MediaKind): string {
  const key = MEDIA_KIND_LABEL_KEYS[kind];
  return t[key] ?? key;
}

export default Object.assign(ProjectsPage, { getProjectCreateDefaults });
