"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { skillDescription, skillExecutionLabel } from "./skillDisplay";

interface SkillMeta {
  name: string;
  description: string;
  execution: "inject" | "subagent";
  enabled: boolean;
  builtin: boolean;
  searchText: string;
}

/** System-level skill management: view, edit, create, enable/disable. */
export default function SkillsPage() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [raw, setRaw] = useState("");
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");

  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () => api<{ skills: SkillMeta[] }>("/api/skills"),
  });

  const toggle = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      api(`/api/skills/${name}`, { method: "PATCH", json: { enabled } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["skills"] }),
  });

  const save = useMutation({
    mutationFn: () => api(`/api/skills/${editing}`, { method: "PUT", json: { raw } }),
    onSuccess: () => {
      setEditing(null);
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  async function openEditor(name: string) {
    const data = await api<{ raw: string }>(`/api/skills/${name}`);
    setRaw(data.raw);
    setEditing(name);
    setCreating(false);
  }

  function openCreate() {
    setRaw(
      "---\nname: my-new-skill\ndescription: What this skill does\nexecution: inject\n---\n\n# Instructions\n\n…\n",
    );
    setEditing(null);
    setCreating(true);
  }

  const create = useMutation({
    mutationFn: () => {
      const nameMatch = raw.match(/^name:\s*([a-z0-9-]+)$/m);
      const descMatch = raw.match(/^description:\s*(.+)$/m);
      const execMatch = raw.match(/^execution:\s*(inject|subagent)$/m);
      const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, "");
      return api("/api/skills", {
        method: "POST",
        json: {
          name: nameMatch?.[1] ?? "",
          description: descMatch?.[1] ?? "",
          execution: (execMatch?.[1] as "inject" | "subagent") ?? "inject",
          instructions: body,
        },
      });
    },
    onSuccess: () => {
      setCreating(false);
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  const normalizedFilter = filter.trim().toLowerCase();
  const visible = (skills.data?.skills ?? []).filter(
    (s) => !normalizedFilter || s.searchText.toLowerCase().includes(normalizedFilter),
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="shrink-0 text-lg font-semibold text-white">{t.skills}</h1>
        <div className="flex min-w-0 flex-1 justify-end gap-2">
          <input
            className="input min-w-0 max-w-72 flex-1"
            placeholder="…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button type="button" className="btn shrink-0 whitespace-nowrap" onClick={openCreate}>
            {t.newSkill}
          </button>
        </div>
      </div>

      {creating && (
        <div className="panel space-y-2 p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-white">{t.newSkill}</span>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn"
                disabled={save.isPending || create.isPending}
                onClick={() => create.mutate()}
              >
                {t.save}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setEditing(null);
                  setCreating(false);
                }}
              >
                {t.cancel}
              </button>
            </div>
          </div>
          <textarea
            className="input h-[50vh] w-full font-mono text-xs leading-relaxed"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
        </div>
      )}

      <div className="panel divide-y divide-edge">
        {visible.map((skill) => (
          <div key={skill.name}>
            <div className="flex items-center gap-3 px-4 py-2">
              <button
                type="button"
                className="text-sm font-medium text-white hover:text-accent"
                onClick={() => openEditor(skill.name)}
              >
                {skill.name}
              </button>
              <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
                {skillDescription(skill.name, locale, skill.description)}
              </span>
              <span className="chip bg-zinc-800 text-zinc-400">
                {skillExecutionLabel(skill.execution, locale)}
              </span>
              <span className="chip bg-zinc-800 text-zinc-400">
                {skill.builtin ? t.builtin : t.custom}
              </span>
              <label className="flex items-center gap-1.5 text-xs text-zinc-400">
                <input
                  type="checkbox"
                  checked={skill.enabled}
                  onChange={(e) => toggle.mutate({ name: skill.name, enabled: e.target.checked })}
                />
                {t.enabled}
              </label>
            </div>
            {editing === skill.name && (
              <div className="space-y-2 border-t border-edge bg-zinc-950/30 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-white">{editing}</span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn"
                      disabled={save.isPending}
                      onClick={() => save.mutate()}
                    >
                      {t.save}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setEditing(null);
                        setCreating(false);
                      }}
                    >
                      {t.cancel}
                    </button>
                  </div>
                </div>
                <textarea
                  className="input h-[50vh] w-full font-mono text-xs leading-relaxed"
                  value={raw}
                  onChange={(e) => setRaw(e.target.value)}
                />
              </div>
            )}
          </div>
        ))}
        {visible.length === 0 && <p className="px-4 py-6 text-sm text-zinc-500">{t.empty}</p>}
      </div>
    </div>
  );
}
