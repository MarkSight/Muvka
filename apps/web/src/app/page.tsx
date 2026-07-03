"use client";

import { SettingsModal } from "@/components/settings/SettingsModal";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ScenarioSummaryDto,
  scenarioDisplayDescription,
  scenarioDisplayName,
  summaryDisplay,
} from "@/lib/scenarios/display";
import { DEFAULT_ENTRY_STAGE_ID, DEFAULT_SCENARIO_ID } from "@/lib/scenarios/registry";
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
import { LogOut, Settings } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactElement, cloneElement, useEffect, useId, useState } from "react";

interface Project {
  id: string;
  name: string;
  intro: string;
  projectType: string;
  genre: string;
  artStyle: string;
  episodeCount: number;
  episodeDurationSec: number;
  videoRatio: string;
  imageQuality: string;
  updatedAt: number;
}

export default function ProjectsPage() {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectType, setProjectType] = useState(DEFAULT_SCENARIO_ID);
  const [name, setName] = useState("");
  const [intro, setIntro] = useState("");
  const [genre, setGenre] = useState<(typeof PROJECT_GENRE_OPTIONS)[number]>(
    PROJECT_GENRE_OPTIONS[0],
  );
  const [artStyle, setArtStyle] = useState<(typeof PROJECT_ART_STYLE_OPTIONS)[number]>(
    PROJECT_ART_STYLE_OPTIONS[0],
  );
  const [episodeCount, setEpisodeCount] = useState(60);
  const [episodeDurationSec, setEpisodeDurationSec] = useState(90);
  const [videoRatio, setVideoRatio] = useState(DEFAULT_VIDEO_RATIO);
  const [imageQuality, setImageQuality] = useState(DEFAULT_RESOLUTION);

  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api<{ user: { id: string; name: string } | null }>("/api/auth/me"),
  });

  useEffect(() => {
    if (me.data && !me.data.user) router.push("/login");
  }, [me.data, router]);

  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => api<{ projects: Project[] }>("/api/projects"),
    enabled: !!me.data?.user,
  });

  // Admin-configured scenario list. The creation picker shows published ones;
  // unpublished scenarios only exist in Settings → Scenarios.
  const scenarios = useQuery({
    queryKey: ["scenarios"],
    queryFn: () => api<{ scenarios: ScenarioSummaryDto[] }>("/api/scenarios"),
    enabled: !!me.data?.user,
  });
  const publishedScenarios = (scenarios.data?.scenarios ?? []).filter((s) => s.published);
  const selectable = publishedScenarios.filter((s) => s.available);

  // Keep the selection valid as the list loads/changes: prefer comic_drama,
  // otherwise the first selectable scenario (D12: none → create stays blocked).
  useEffect(() => {
    if (!scenarios.data) return;
    if (selectable.some((s) => s.id === projectType)) return;
    const fallback = selectable.find((s) => s.id === DEFAULT_SCENARIO_ID) ?? selectable[0];
    if (fallback) setProjectType(fallback.id);
  }, [scenarios.data, selectable, projectType]);

  /** Landing stage for a project's scenario (deleted/custom types → novel). */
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
        },
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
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
      router.push(`/p/${data.project.id}/${entryStageFor(data.project.projectType)}`);
    },
  });

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <div className="flex h-screen overflow-hidden">
      <aside className="flex h-screen w-52 shrink-0 flex-col border-r border-edge bg-panel p-3">
        <div className="mb-4 px-2 text-sm font-semibold text-white">{t.appName}</div>
        <nav className="flex-1 space-y-1">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-zinc-400 hover:text-zinc-200"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings size={15} />
            {t.settings}
          </button>
        </nav>
        <button
          type="button"
          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-zinc-400 hover:text-zinc-200"
          onClick={logout}
        >
          <LogOut size={15} />
          {t.logout}
        </button>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto p-8">
        <div className="mx-auto max-w-4xl space-y-6">
          <header className="flex items-center justify-between">
            <h1 className="text-xl font-semibold text-white">{t.projects}</h1>
            <div className="flex gap-2">
              <button type="button" className="btn" onClick={() => setShowCreate(true)}>
                {t.newProject}
              </button>
              <button type="button" className="btn-ghost" onClick={logout}>
                {t.logout}
              </button>
            </div>
          </header>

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
                        className={`rounded-md border p-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
                          selected
                            ? "border-accent bg-accent/20 text-white"
                            : "border-edge text-zinc-300 hover:border-accent"
                        }`}
                      >
                        <span className="block font-medium">
                          {scenarioDisplayName(display, t as Record<string, string>)}
                        </span>
                        <span className="mt-0.5 block text-[11px] text-zinc-500">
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
              </div>
              <Field label={t.projectName}>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label={t.projectIntro}>
                <textarea
                  className="input min-h-24 resize-y"
                  value={intro}
                  onChange={(e) => setIntro(e.target.value)}
                />
              </Field>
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
                <Field label={t.episodeCount}>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    value={episodeCount}
                    onChange={(e) => setEpisodeCount(Number(e.target.value))}
                  />
                </Field>
                <Field label={t.episodeDurationSec}>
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
              <p className="text-xs text-zinc-500">
                {t.outputSize}: {formatDimensions(videoRatio, imageQuality)}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={
                    !name ||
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

          <div className="grid grid-cols-2 gap-4">
            {projects.data?.projects.map((project) => (
              <button
                type="button"
                key={project.id}
                className="panel cursor-pointer p-4 text-left hover:border-accent"
                onClick={() =>
                  router.push(`/p/${project.id}/${entryStageFor(project.projectType)}`)
                }
              >
                <h2 className="font-medium text-white">{project.name}</h2>
                <p className="mt-1 text-sm text-zinc-400">
                  {project.genre || "—"} · {project.episodeCount} {t.episodes} ·{" "}
                  {project.videoRatio ?? DEFAULT_VIDEO_RATIO}
                </p>
              </button>
            ))}
            {projects.data?.projects.length === 0 && (
              <p className="col-span-2 text-sm text-zinc-500">{t.empty}</p>
            )}
          </div>
        </div>
      </main>
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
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
