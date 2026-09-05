"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
} from "@markartland/shared/projectOptions";
import { useQuery } from "@tanstack/react-query";

interface PersonaProject {
  id: string;
  genre: string;
  artStyle: string;
}

/**
 * Settings → Persona & Style: the project's creative identity — genre and art
 * style, locked at creation. This used to be shown (read-only) inline inside
 * the general "Project" settings tab; it now has its own home so persona/style
 * content has one clear, dedicated place to live and grow (a full
 * `directorStyles` editor is a larger follow-up, out of scope here).
 */
export function PersonaSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: PersonaProject }>(`/api/projects/${projectId}`),
  });
  const genre = project.data?.project.genre ?? "";
  const artStyle = project.data?.project.artStyle ?? "";

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-white">{t.personaSection}</h2>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label={t.genre}>
          <select className="input disabled:opacity-60" disabled value={genre}>
            {PROJECT_GENRE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`genre_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t.artStyle}>
          <select className="input disabled:opacity-60" disabled value={artStyle}>
            {PROJECT_ART_STYLE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`artStyle_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="text-xs text-zinc-500">{t.lockedAfterCreate}</p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="block space-y-1">
      <span className="text-xs text-zinc-400">{label}</span>
      {children}
    </div>
  );
}
