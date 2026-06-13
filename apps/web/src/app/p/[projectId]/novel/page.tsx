"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";

interface ChapterRow {
  id: string;
  index: number;
  title: string;
  wordCount: number;
  eventState: string;
  eventError: string | null;
}

interface EventRow {
  id: string;
  chapterTitle: string;
  characters: string[];
  coreEvent: string;
  mainPlotRelevance: number;
  informationDensity: number;
  estimatedDurationSec: number;
  emotionalIntensity: number;
  adaptationValue: number;
}

export default function NovelPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [view, setView] = useState<"chapters" | "events">("chapters");

  const chapters = useQuery({
    queryKey: ["chapters", projectId],
    queryFn: () => api<{ chapters: ChapterRow[] }>(`/api/projects/${projectId}/chapters`),
    // Poll fast while extraction is in flight, slow when idle.
    refetchInterval: (query) =>
      query.state.data?.chapters.some(
        (c) => c.eventState === "queued" || c.eventState === "generating",
      )
        ? 2000
        : 8000,
  });
  const events = useQuery({
    queryKey: ["events", projectId],
    queryFn: () => api<{ events: EventRow[] }>(`/api/projects/${projectId}/events`),
    enabled: view === "events",
    refetchInterval: 5000,
  });

  const importNovel = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel`, { method: "POST", json: { title, text } }),
    onSuccess: () => {
      setTitle("");
      setText("");
      queryClient.invalidateQueries({ queryKey: ["chapters", projectId] });
    },
  });

  const extract = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/chapters/extract`, {
        method: "POST",
        json: { chapterIds: selected },
      }),
    onSuccess: () => {
      setSelected([]);
      queryClient.invalidateQueries({ queryKey: ["chapters", projectId] });
    },
  });

  const hasChapters = (chapters.data?.chapters.length ?? 0) > 0;

  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-white">{t.novel}</h1>

      {!hasChapters && (
        <div className="panel space-y-3 p-4">
          <h2 className="text-sm font-medium text-zinc-300">{t.importNovel}</h2>
          <input
            className="input"
            placeholder={t.projectName}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <textarea
            className="input h-48 font-mono text-xs"
            placeholder={t.pasteNovel}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={!title || !text || importNovel.isPending}
            onClick={() => importNovel.mutate()}
          >
            {t.importNovel}
          </button>
        </div>
      )}

      {hasChapters && (
        <>
          <div className="flex items-center gap-1 border-b border-edge">
            <button
              type="button"
              className={`tab ${view === "chapters" ? "tab-active" : ""}`}
              onClick={() => setView("chapters")}
            >
              {t.chapters}
            </button>
            <button
              type="button"
              className={`tab ${view === "events" ? "tab-active" : ""}`}
              onClick={() => setView("events")}
            >
              {t.events}
            </button>
            {view === "chapters" && (
              <button
                type="button"
                className="btn ml-auto mb-1"
                disabled={selected.length === 0 || extract.isPending}
                onClick={() => extract.mutate()}
              >
                {t.extractEvents} ({selected.length})
              </button>
            )}
          </div>

          {view === "chapters" && (
            <div className="panel divide-y divide-edge">
              {chapters.data?.chapters.map((chapter) => (
                <label
                  key={chapter.id}
                  className="flex cursor-pointer items-center gap-3 px-4 py-2 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(chapter.id)}
                    onChange={(e) =>
                      setSelected((prev) =>
                        e.target.checked
                          ? [...prev, chapter.id]
                          : prev.filter((id) => id !== chapter.id),
                      )
                    }
                  />
                  <span className="w-10 text-zinc-500">#{chapter.index + 1}</span>
                  <span className="flex-1 text-zinc-200">{chapter.title}</span>
                  <span className="text-xs text-zinc-500">{chapter.wordCount}</span>
                  <StateChip state={chapter.eventState} error={chapter.eventError} />
                </label>
              ))}
            </div>
          )}

          {view === "events" && (
            <div className="panel overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-zinc-500">
                  <tr>
                    {[
                      "",
                      t.chapters,
                      t.characters,
                      "Event",
                      "Plot",
                      "Info",
                      "Sec",
                      "Emotion",
                      "Value",
                    ].map((h) => (
                      <th key={h || "row-number"} className="px-3 py-2 font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-edge">
                  {events.data?.events.map((event, i) => (
                    <tr key={event.id}>
                      <td className="px-3 py-2 text-zinc-500">{i + 1}</td>
                      <td className="px-3 py-2">{event.chapterTitle}</td>
                      <td className="px-3 py-2">{event.characters.join(", ")}</td>
                      <td className="px-3 py-2 text-zinc-200">{event.coreEvent}</td>
                      <td className="px-3 py-2">{event.mainPlotRelevance}</td>
                      <td className="px-3 py-2">{event.informationDensity}</td>
                      <td className="px-3 py-2">{event.estimatedDurationSec}</td>
                      <td className="px-3 py-2">{event.emotionalIntensity}</td>
                      <td className="px-3 py-2">{event.adaptationValue}</td>
                    </tr>
                  ))}
                  {events.data?.events.length === 0 && (
                    <tr>
                      <td colSpan={9} className="px-3 py-6 text-center text-zinc-500">
                        {t.empty}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StateChip({ state, error }: { state: string; error?: string | null }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    idle: "bg-zinc-700 text-zinc-300",
    queued: "bg-amber-900 text-amber-300",
    generating: "bg-blue-900 text-blue-300",
    succeeded: "bg-emerald-900 text-emerald-300",
    failed: "bg-red-900 text-red-300",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  const active = state === "queued" || state === "generating";
  return (
    <span
      className={`chip inline-flex items-center gap-1 ${colors[state] ?? colors.idle}`}
      title={state === "failed" && error ? error : undefined}
    >
      {active && (
        <span className="h-2 w-2 animate-spin rounded-full border border-current border-t-transparent" />
      )}
      {label}
    </span>
  );
}
