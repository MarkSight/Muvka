"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { DEFAULT_SCENARIO_ID, listScenarios } from "@/lib/scenarios/registry";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

interface Project {
  id: string;
  name: string;
  intro: string;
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
  const [projectType, setProjectType] = useState(DEFAULT_SCENARIO_ID);
  const [name, setName] = useState("");
  const [intro, setIntro] = useState("");
  const [genre, setGenre] = useState("");
  const [artStyle, setArtStyle] = useState("");
  const [episodeCount, setEpisodeCount] = useState(60);
  const [episodeDurationSec, setEpisodeDurationSec] = useState(90);
  const [videoRatio, setVideoRatio] = useState("9:16");
  const [imageQuality, setImageQuality] = useState("standard");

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
      setGenre("");
      setArtStyle("");
      setEpisodeCount(60);
      setEpisodeDurationSec(90);
      setVideoRatio("9:16");
      setImageQuality("standard");
      router.push(`/p/${data.project.id}/novel`);
    },
  });

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-8">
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
              {listScenarios().map((scenario) => {
                const selected = projectType === scenario.id;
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
                      {t[scenario.nameKey as keyof typeof t]}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-zinc-500">
                      {scenario.available ? t[scenario.descriptionKey as keyof typeof t] : t.comingSoon}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <input
            className="input"
            placeholder={t.projectName}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            className="input min-h-24 resize-y"
            placeholder="Project intro"
            value={intro}
            onChange={(e) => setIntro(e.target.value)}
          />
          <div className="flex gap-3">
            <input
              className="input"
              placeholder={t.genre}
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
            />
            <input
              className="input"
              placeholder="Art style"
              value={artStyle}
              onChange={(e) => setArtStyle(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <input
              className="input"
              type="number"
              min={1}
              placeholder={t.episodes}
              value={episodeCount}
              onChange={(e) => setEpisodeCount(Number(e.target.value))}
            />
            <input
              className="input"
              type="number"
              min={1}
              placeholder="Sec / episode"
              value={episodeDurationSec}
              onChange={(e) => setEpisodeDurationSec(Number(e.target.value))}
            />
            <select
              className="input"
              value={videoRatio}
              onChange={(e) => setVideoRatio(e.target.value)}
            >
              <option value="9:16">9:16</option>
              <option value="16:9">16:9</option>
              <option value="1:1">1:1</option>
              <option value="4:3">4:3</option>
            </select>
            <select
              className="input"
              value={imageQuality}
              onChange={(e) => setImageQuality(e.target.value)}
            >
              <option value="standard">Standard</option>
              <option value="high">High</option>
            </select>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn"
              disabled={!name || createProject.isPending}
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
            onClick={() => router.push(`/p/${project.id}/novel`)}
          >
            <h2 className="font-medium text-white">{project.name}</h2>
            <p className="mt-1 text-sm text-zinc-400">
              {project.genre || "—"} · {project.episodeCount} {t.episodes} ·{" "}
              {project.videoRatio ?? "9:16"}
            </p>
          </button>
        ))}
        {projects.data?.projects.length === 0 && (
          <p className="col-span-2 text-sm text-zinc-500">{t.empty}</p>
        )}
      </div>
    </main>
  );
}
