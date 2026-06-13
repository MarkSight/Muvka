"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

interface Project {
  id: string;
  name: string;
  intro: string;
  genre: string;
  episodeCount: number;
  updatedAt: number;
}

export default function ProjectsPage() {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [genre, setGenre] = useState("");
  const [episodeCount, setEpisodeCount] = useState(60);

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
        json: { name, genre, episodeCount },
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      setShowCreate(false);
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
          <input
            className="input"
            placeholder={t.projectName}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="flex gap-3">
            <input
              className="input"
              placeholder={t.genre}
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
            />
            <input
              className="input w-32"
              type="number"
              min={1}
              placeholder={t.episodes}
              value={episodeCount}
              onChange={(e) => setEpisodeCount(Number(e.target.value))}
            />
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
              {project.genre || "—"} · {project.episodeCount} {t.episodes}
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
