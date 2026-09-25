"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { OutlineSidebar } from "@/components/OutlineSidebar";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { EmptyState } from "@/components/workflow/EmptyState";
import { WorkspaceAuxiliary } from "@/components/workflow/WorkspaceSupport";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import {
  type TaskLike,
  isActiveTask,
  isEquivalentTaskActive,
  taskButtonState,
} from "@/lib/client/taskButtons";
import {
  invalidateTaskSubmissionQueries,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { estimateTextareaRows } from "@/lib/client/textareaRows";
import { evaluateSourceAnchor } from "@/lib/eventSourceAnchor";
import { useI18n } from "@/lib/i18n/provider";
import { UNTITLED_NOVEL } from "@markartland/shared";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

interface NovelRow {
  id: string;
  title: string;
  mode: string;
  idea: string;
  styleId: string;
  status: string;
  setup: Record<string, unknown>;
}

interface BibleRow {
  novelId: string;
  structured: Record<string, unknown>;
  content: string;
  state: string;
  errorReason: string | null;
}

interface ChapterRow {
  id: string;
  index: number;
  title: string;
  content?: string;
  outline: string;
  summary: string;
  wordCount: number;
  writeState: string;
  writeError: string | null;
  eventState: string;
  eventError: string | null;
}

interface EventRow {
  id: string;
  chapterId: string;
  chapterTitle: string;
  chapterContent?: string;
  chapterIndex?: number;
  eventIndex?: number;
  characters: string[];
  coreEvent: string;
  mainPlotRelevance: number;
  informationDensity: number;
  estimatedDurationSec: number;
  emotionalIntensity: number;
  adaptationValue: number;
  sourceStart: number | null;
  sourceEnd: number | null;
  sourceQuote: string;
  confirmState: "pending" | "confirmed" | "edited" | "rejected";
  confirmedAt: number | null;
}

interface MemoryRow {
  rollingSynopsis: string;
  keyFacts: Record<string, unknown>;
  lastChapterIndex: number;
  tail: string;
}

type Tab = "setup" | "bible" | "chapters" | "events";

interface SourceFocus {
  chapterId: string;
  start: number;
  end: number;
}

const activeTasksRefetch = activeOnlyQueryRefetchInterval<{ tasks: TaskLike[] }>(
  1500,
  (data) => data?.tasks,
);

function isStoryBibleTaskActive(tasks: TaskLike[], novelId: string | null | undefined): boolean {
  if (!novelId) return false;
  return isEquivalentTaskActive(tasks, {
    type: "story_bible_generation",
    relatedObject: { kind: "novel", id: novelId },
  });
}

function isChapterOutlineTaskActive(
  tasks: TaskLike[],
  novelId: string | null | undefined,
  append: boolean,
  count?: number,
): boolean {
  if (!novelId) return false;
  return isEquivalentTaskActive(tasks, {
    type: "chapter_outline_generation",
    relatedObject: { kind: "novel", id: novelId },
    payload: count === undefined ? { append } : { append, count },
  });
}

function isAnyChapterOutlineTaskActive(
  tasks: TaskLike[],
  novelId: string | null | undefined,
): boolean {
  if (!novelId) return false;
  return tasks.some(
    (task) =>
      isActiveTask(task) &&
      task.type === "chapter_outline_generation" &&
      task.relatedObject?.kind === "novel" &&
      task.relatedObject.id === novelId,
  );
}

function isChapterWritingTaskActive(tasks: TaskLike[], chapterId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "chapter_writing",
    relatedObject: { kind: "chapter", id: chapterId },
  });
}

function isAnyChapterWritingTaskActive(tasks: TaskLike[]): boolean {
  return tasks.some((task) => isActiveTask(task) && task.type === "chapter_writing");
}

function isChapterEventExtractionTaskActive(tasks: TaskLike[], chapterId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "chapter_event_extraction",
    relatedObject: { kind: "chapter", id: chapterId },
  });
}

export default function NovelPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("setup");
  const searchParams = useSearchParams();
  const requestedChapter =
    searchParams.get("objectKind") === "chapter" ? searchParams.get("objectId") : null;
  const userTabRef = useRef(false);
  useEffect(() => {
    if (requestedChapter) {
      userTabRef.current = true;
      setTab("chapters");
    }
  }, [requestedChapter]);
  const handleTabChange = (next: Tab) => {
    userTabRef.current = true;
    setTab(next);
  };
  const [sourceFocus, setSourceFocus] = useState<SourceFocus | null>(null);
  const invalidate = (key: string) => queryClient.invalidateQueries({ queryKey: [key, projectId] });

  const novels = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api<{ novels: NovelRow[] }>(`/api/projects/${projectId}/novel`),
  });
  const novel = novels.data?.novels[0] ?? null;

  const chapters = useQuery({
    queryKey: ["chapters", projectId],
    queryFn: () =>
      api<{ chapters: ChapterRow[] }>(`/api/projects/${projectId}/chapters?view=summary`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ chapters: ChapterRow[] }>(
      2000,
      (data) => data?.chapters,
    ),
  });

  const bible = useQuery({
    queryKey: ["bible", projectId],
    queryFn: () => api<{ bible: BibleRow | null }>(`/api/projects/${projectId}/novel/bible`),
    refetchInterval: (q) =>
      q.state.data?.bible && isActiveGenerationState(q.state.data.bible.state) ? 2000 : false,
  });

  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: activeTasksRefetch,
  });

  const events = useQuery({
    queryKey: ["events", projectId],
    queryFn: () => api<{ events: EventRow[] }>(`/api/projects/${projectId}/events`),
    enabled: tab === "events",
  });

  const hasNovel = !!novel;
  const hasChapters = (chapters.data?.chapters.length ?? 0) > 0;
  const hasBible = !!bible.data?.bible;
  // Writing/extending is available once a novel can be guided by a bible:
  // authored novels always, imported novels once a bible has been generated.
  const canWrite = novel?.mode === "authored" || hasBible;
  const taskRows = tasks.data?.tasks ?? [];

  // Land on the most useful sheet once the data is known,
  // but never override a tab the user manually selected.
  useEffect(() => {
    if (!novels.data || userTabRef.current) return;
    if (!hasNovel) setTab("setup");
    else if (novel?.mode === "authored" && !hasChapters) setTab("bible");
    else setTab("chapters");
  }, [novels.data, hasNovel, hasChapters, novel?.mode]);

  const tabs: { id: Tab; label: string }[] = [
    { id: "setup", label: t.novelSetup },
    { id: "bible", label: t.storyBible },
    { id: "chapters", label: t.chapters },
    { id: "events", label: t.events },
  ];

  return (
    <div className="space-y-6">
      <h1 className="text-20 font-medium text-fg-heading">{t.novel}</h1>

      <div className="flex items-center gap-1 border-b border-line">
        {tabs.map((tb) => (
          <button
            key={tb.id}
            type="button"
            className={`tab ${tab === tb.id ? "tab-active" : ""}`}
            onClick={() => handleTabChange(tb.id)}
          >
            {tb.label}
          </button>
        ))}
      </div>

      {tab === "setup" &&
        (novels.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <SetupSheet novel={novel} onChanged={() => invalidate("novels")} />
        ))}
      {tab === "bible" &&
        (bible.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <BibleSheet
            projectId={projectId}
            bible={bible.data?.bible ?? null}
            hasNovel={hasNovel}
            novelId={novel?.id ?? bible.data?.bible?.novelId ?? null}
            tasks={taskRows}
            onChanged={() => {
              invalidate("bible");
              invalidate("chapters");
              invalidate("novels");
              invalidate("tasks");
            }}
            onOpenSetup={() => setTab("setup")}
          />
        ))}
      {tab === "chapters" &&
        (chapters.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <ChaptersSheet
            projectId={projectId}
            chapters={chapters.data?.chapters ?? []}
            canWrite={canWrite}
            novelId={novel?.id ?? bible.data?.bible?.novelId ?? null}
            tasks={taskRows}
            sourceFocus={sourceFocus}
            onChanged={() => {
              invalidate("chapters");
              invalidate("tasks");
            }}
          />
        ))}
      {tab === "events" &&
        (events.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <EventsSheet
            projectId={projectId}
            events={events.data?.events ?? []}
            onSourceFocus={(focus) => {
              setSourceFocus(focus);
              setTab("chapters");
            }}
          />
        ))}
    </div>
  );
}

/* éˆ¹â‚¬éˆ¹â‚¬ Setup sheet éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬ */

function SetupSheet({ novel, onChanged }: { novel: NovelRow | null; onChanged: () => void }) {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const [mode, setMode] = useState<"authored" | "import">("authored");

  // Authoring fields
  const [title, setTitle] = useState("");
  const [idea, setIdea] = useState("");
  const [words, setWords] = useState(2000);
  const [total, setTotal] = useState(12);
  const [tone, setTone] = useState("");

  // Import fields
  const [importText, setImportText] = useState("");

  const createAuthored = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel`, {
        method: "POST",
        json: {
          mode: "authored",
          title,
          idea,
          setup: { chapterTargetWords: words, targetChapters: total, tone },
        },
      }),
    onSuccess: onChanged,
  });
  const createImport = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel`, {
        method: "POST",
        json: { mode: "import", title, text: importText },
      }),
    onSuccess: onChanged,
  });

  if (novel) {
    const setup = novel.setup ?? {};
    return (
      <div className="panel space-y-2 p-4 text-sm">
        <Row label={t.novelTitle}>
          {novel.title === UNTITLED_NOVEL ? t.untitledNovel : novel.title}
        </Row>
        <Row label={t.novelMode}>{novel.mode === "authored" ? t.authorNew : t.importExisting}</Row>
        {novel.mode === "authored" && (
          <>
            <Row label={t.novelIdea}>{novel.idea}</Row>
            <Row label={t.wordsPerChapter}>{String(setup.chapterTargetWords ?? "-")}</Row>
            <Row label={t.totalChapters}>{String(setup.targetChapters ?? "-")}</Row>
          </>
        )}
        <Row label={t.status}>{novel.status}</Row>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-1">
        <button
          type="button"
          className={`tab ${mode === "authored" ? "tab-active" : ""}`}
          onClick={() => setMode("authored")}
        >
          {t.authorNew}
        </button>
        <button
          type="button"
          className={`tab ${mode === "import" ? "tab-active" : ""}`}
          onClick={() => setMode("import")}
        >
          {t.importExisting}
        </button>
      </div>

      {mode === "authored" ? (
        <div className="panel space-y-3 p-4">
          <input
            className="input"
            placeholder={t.novelTitle}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <textarea
            className="input h-32"
            placeholder={t.novelIdea}
            value={idea}
            onChange={(e) => setIdea(e.target.value)}
          />
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-fg-muted">
              {t.novelTone}
              <input
                className="input mt-1"
                value={tone}
                onChange={(e) => setTone(e.target.value)}
              />
            </label>
            <label className="text-xs text-fg-muted">
              {t.wordsPerChapter}
              <input
                type="number"
                className="input mt-1"
                value={words}
                onChange={(e) => setWords(Number(e.target.value))}
              />
            </label>
            <label className="text-xs text-fg-muted">
              {t.totalChapters}
              <input
                type="number"
                className="input mt-1"
                value={total}
                onChange={(e) => setTotal(Number(e.target.value))}
              />
            </label>
          </div>
          <button
            type="button"
            className="btn"
            disabled={!title || !idea || createAuthored.isPending}
            onClick={() => createAuthored.mutate()}
          >
            {t.generateBible}
          </button>
        </div>
      ) : (
        <div className="panel space-y-3 p-4">
          <input
            className="input"
            placeholder={t.novelTitle}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <textarea
            className="input h-48 font-mono text-xs"
            placeholder={t.pasteNovel}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={!title || !importText || createImport.isPending}
            onClick={() => createImport.mutate()}
          >
            {t.importNovel}
          </button>
        </div>
      )}
    </div>
  );
}

/* Settings (Bible) sheet */

// [structuredKey, i18nKey, wide]: short fields share a 2-col row; wide ones
// (world/lore/plot/synopsis) span the full width with a taller box.
const STRING_SECTIONS: [string, string, boolean][] = [
  ["genre", "bibleGenre", false],
  ["premise", "biblePremise", false],
  ["theme", "bibleTheme", false],
  ["powerSystem", "biblePowerSystem", false],
  ["conflict", "bibleConflict", false],
  ["styleNotes", "bibleStyleNotes", false],
  ["world", "bibleWorld", true],
  ["lore", "bibleLore", true],
  ["mainPlot", "bibleMainPlot", true],
  ["synopsis", "bibleSynopsis", true],
];
const LIST_SECTIONS: [string, string][] = [
  ["factions", "bibleFactions"],
  ["characterArcs", "bibleCharacterArcs"],
];

function AutoGrowTextarea({
  value,
  minRows,
  charsPerLine,
  className = "",
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  value: string;
  minRows: number;
  charsPerLine: number;
}) {
  return (
    <textarea
      {...props}
      rows={estimateTextareaRows(value, { minRows, charsPerLine })}
      className={`input overflow-hidden resize-none whitespace-pre-wrap text-fg ${className}`}
      value={value}
    />
  );
}

function BibleSheet({
  projectId,
  bible,
  hasNovel,
  novelId,
  tasks,
  onChanged,
  onOpenSetup,
}: {
  projectId: string;
  bible: BibleRow | null;
  hasNovel: boolean;
  novelId: string | null;
  tasks: TaskLike[];
  onChanged: () => void;
  /** Empty-state CTA: hand the user to the tab that can actually import a novel. */
  onOpenSetup: () => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const bibleStream = useGenerationStream(novelId ? `bible:${novelId}` : null);

  // Sync the editable draft whenever a fresh bible arrives.
  useEffect(() => {
    if (bible) setDraft(bible.structured ?? {});
  }, [bible]);

  const regen = useMutation({
    mutationFn: () => api(`/api/projects/${projectId}/novel/bible`, { method: "POST" }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/bible`, {
        method: "PUT",
        json: { structured: draft },
      }),
    onSuccess: onChanged,
  });
  const outline = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: false },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  if (!hasNovel) {
    return (
      <EmptyState
        spec={{
          variant: "import",
          iconKey: "import",
          titleKey: "workflowEmptyNovelTitle",
          bodyKey: "workflowEmptyNovelBody",
          primaryCta: { labelKey: "workflowEmptyNovelCta", onClick: onOpenSetup },
        }}
      />
    );
  }
  // No bible yet (e.g. an imported novel, or before first generation): offer
  // to generate one. For imported novels it is derived from the manuscript.
  if (!bible) {
    const generateState = taskButtonState({
      label: t.generateBible,
      activeLabel: t.generating,
      active: isStoryBibleTaskActive(tasks, novelId),
      submitting: regen.isPending,
    });
    return (
      <div className="panel space-y-3 p-6 text-center text-sm text-fg-subtle">
        <p>{t.noBibleYet}</p>
        {operationMessage && (
          <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-status-danger-fg">
            {operationMessage}
          </div>
        )}
        <button
          type="button"
          className="btn mx-auto"
          disabled={generateState.disabled}
          onClick={() => regen.mutate()}
        >
          {generateState.busy && <Loader2 size={13} className="animate-spin" />}
          {generateState.label}
        </button>
      </div>
    );
  }

  const setField = (key: string, value: unknown) => setDraft((prev) => ({ ...prev, [key]: value }));

  const characters: Record<string, unknown>[] = Array.isArray(draft.characters)
    ? (draft.characters as Record<string, unknown>[])
    : [];
  const updateChar = (i: number, key: string, val: string) =>
    setField(
      "characters",
      characters.map((c, idx) => (idx === i ? { ...c, [key]: val } : c)),
    );
  const addChar = () =>
    setField("characters", [...characters, { name: "", role: "", bio: "", arc: "" }]);
  const removeChar = (i: number) =>
    setField(
      "characters",
      characters.filter((_, idx) => idx !== i),
    );

  const bibleActive =
    isActiveGenerationState(bible.state) || isStoryBibleTaskActive(tasks, novelId);
  const outlineActive = isChapterOutlineTaskActive(tasks, novelId, false);
  const regenerateState = taskButtonState({
    label: t.regenerateBible,
    activeLabel: t.generating,
    active: bibleActive,
    submitting: regen.isPending,
  });
  const saveState = taskButtonState({
    label: t.saveBible,
    submittingLabel: t.saveBible,
    disabled: bibleActive,
    submitting: save.isPending,
  });
  const outlineState = taskButtonState({
    label: t.generateOutline,
    activeLabel: t.generating,
    active: outlineActive,
    submitting: outline.isPending,
    disabled: bibleActive,
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <StateChip state={bible.state} error={bible.errorReason} showSpinner />
        <button
          type="button"
          className="btn"
          disabled={regenerateState.disabled}
          onClick={async () => {
            // A bible already exists here, so regenerating overwrites the
            // current (possibly hand-edited) one â€” confirm first.
            if (!(await confirm(t.regenerateConfirm))) return;
            regen.mutate();
          }}
        >
          {regenerateState.busy && <Loader2 size={13} className="animate-spin" />}
          {regenerateState.label}
        </button>
        <button
          type="button"
          className="btn"
          disabled={saveState.disabled}
          onClick={() => save.mutate()}
        >
          {saveState.busy && <Loader2 size={13} className="animate-spin" />}
          {saveState.label}
        </button>
        <button
          type="button"
          className="btn ml-auto"
          disabled={outlineState.disabled}
          onClick={() => outline.mutate()}
        >
          {outlineState.busy && <Loader2 size={13} className="animate-spin" />}
          {outlineState.label}
        </button>
      </div>

      {operationMessage && (
        <div className="panel border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      {isStreaming(bibleStream) ? (
        <div className="panel result-surface p-4">
          <StreamingTextView text={bibleStream?.text ?? ""} className="text-sm" plain />
        </div>
      ) : (
        <div className="panel result-surface grid grid-cols-1 gap-x-4 gap-y-3 p-4 sm:grid-cols-2">
          {STRING_SECTIONS.map(([key, labelKey, wide]) => (
            <label
              key={key}
              htmlFor={`bible-${key}`}
              className={`flex h-full flex-col text-xs text-fg-muted ${wide ? "sm:col-span-2" : ""}`}
            >
              {t[labelKey as keyof typeof t]}
              <AutoGrowTextarea
                id={`bible-${key}`}
                minRows={wide ? 3 : 2}
                charsPerLine={wide ? 118 : 56}
                className="mt-1 min-w-0 flex-1 text-sm"
                value={typeof draft[key] === "string" ? (draft[key] as string) : ""}
                onChange={(e) => setField(key, e.target.value)}
              />
            </label>
          ))}
          {LIST_SECTIONS.map(([key, labelKey]) => (
            <label
              key={key}
              htmlFor={`bible-${key}`}
              className="flex h-full flex-col text-xs text-fg-muted sm:col-span-2"
            >
              {t[labelKey as keyof typeof t]}{" "}
              <span className="text-fg-subtle">({t.biblePerLine})</span>
              <AutoGrowTextarea
                id={`bible-${key}`}
                minRows={2}
                charsPerLine={118}
                className="mt-1 min-w-0 flex-1 text-sm"
                value={Array.isArray(draft[key]) ? (draft[key] as string[]).join("\n") : ""}
                onChange={(e) => setField(key, e.target.value.split("\n").filter(Boolean))}
              />
            </label>
          ))}
          <div className="text-xs text-fg-muted sm:col-span-2">
            <div className="mb-1 flex items-center justify-between">
              <span>{t.bibleCharacters}</span>
              <button type="button" className="btn-ghost" onClick={addChar}>
                {t.addCharacter}
              </button>
            </div>
            <div className="space-y-2">
              {characters.length === 0 && <p className="text-fg-subtle">-</p>}
              {characters.map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: in-place editor, rows only added/removed at the end
                <div key={i} className="space-y-2 rounded-lg border border-line p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="input min-w-0 flex-1"
                      placeholder={t.charName}
                      value={String(c.name ?? "")}
                      onChange={(e) => updateChar(i, "name", e.target.value)}
                    />
                    <input
                      className="input min-w-0 flex-1"
                      placeholder={t.charRole}
                      value={String(c.role ?? "")}
                      onChange={(e) => updateChar(i, "role", e.target.value)}
                    />
                    <button type="button" className="btn-ghost" onClick={() => removeChar(i)}>
                      {t.delete}
                    </button>
                  </div>
                  <AutoGrowTextarea
                    minRows={2}
                    charsPerLine={110}
                    className="text-sm"
                    placeholder={t.charBio}
                    value={String(c.bio ?? "")}
                    onChange={(e) => updateChar(i, "bio", e.target.value)}
                  />
                  <AutoGrowTextarea
                    minRows={2}
                    charsPerLine={110}
                    className="text-sm"
                    placeholder={t.charArc}
                    value={String(c.arc ?? "")}
                    onChange={(e) => updateChar(i, "arc", e.target.value)}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {dialog}
    </div>
  );
}

/* éˆ¹â‚¬éˆ¹â‚¬ Chapters sheet éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬ */

function ChaptersSheet({
  projectId,
  chapters,
  canWrite,
  novelId,
  tasks,
  sourceFocus,
  onChanged,
}: {
  projectId: string;
  chapters: ChapterRow[];
  canWrite: boolean;
  novelId: string | null;
  tasks: TaskLike[];
  sourceFocus: SourceFocus | null;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const { setAnchor } = useWorkflowAnchor(projectId);
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const searchParams = useSearchParams();
  const requestedChapter =
    searchParams.get("objectKind") === "chapter" ? searchParams.get("objectId") : null;
  const appliedChapter = useRef<string | null>(null);
  useEffect(() => {
    if (
      requestedChapter &&
      appliedChapter.current !== requestedChapter &&
      chapters.some((chapter) => chapter.id === requestedChapter)
    ) {
      appliedChapter.current = requestedChapter;
      setOpen(requestedChapter);
      document.getElementById(`chapter-${requestedChapter}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [requestedChapter, chapters]);
  const [showMemory, setShowMemory] = useState(false);
  const [extendN, setExtendN] = useState(6);
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const outlineStream = useGenerationStream(novelId ? `outline:${novelId}` : null);
  // The chapter currently being reworked + its (optional) guidance note.
  const [reworkId, setReworkId] = useState<string | null>(null);
  const [reworkText, setReworkText] = useState("");

  useEffect(() => {
    if (sourceFocus) setOpen(sourceFocus.chapterId);
  }, [sourceFocus]);

  const write = useMutation({
    mutationFn: (body: {
      chapterIds?: string[];
      all?: boolean;
      next?: boolean;
      instruction?: string;
    }) => api(`/api/projects/${projectId}/novel/chapters/write`, { method: "POST", json: body }),
    onSuccess: () => {
      setReworkId(null);
      setReworkText("");
      setOperationMessage(null);
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["chapters", projectId],
        ["chapter", projectId],
      ]);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const extend = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: true, count: extendN },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  // Fresh outline: the first step before any chapter can be written.
  const outline = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: false },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const extract = useMutation({
    mutationFn: (chapterIds: string[]) =>
      api(`/api/projects/${projectId}/chapters/extract`, {
        method: "POST",
        json: { chapterIds },
      }),
    onSuccess: () => {
      setSelected([]);
      setOperationMessage(null);
      invalidateTaskSubmissionQueries(queryClient, projectId, [["events", projectId]]);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const existingEvents = useQuery({
    queryKey: ["events", projectId, "chapter-confirmation"],
    queryFn: () =>
      api<{ events: Pick<EventRow, "chapterIndex" | "confirmState">[] }>(
        `/api/projects/${projectId}/events`,
      ),
  });
  const nextWritableId =
    chapters.find((chapter) => chapter.writeState === "idle" || chapter.writeState === "failed")
      ?.id ?? null;
  const writingActive =
    isAnyChapterWritingTaskActive(tasks) ||
    chapters.some((chapter) => isActiveGenerationState(chapter.writeState));
  const selectedReadyForExtraction = selected.filter(
    (id) => !isChapterEventExtractionTaskActive(tasks, id),
  );
  const selectedExtractionActive =
    selected.length > 0 &&
    selectedReadyForExtraction.length === 0 &&
    selected.some((id) => isChapterEventExtractionTaskActive(tasks, id));

  // No chapters yet: writing has nothing to act on, so surface the actual
  // first step: generate the chapter outline right here instead of a dead end.
  if (chapters.length === 0) {
    const outlineState = taskButtonState({
      label: t.generateOutline,
      activeLabel: t.generating,
      active: isChapterOutlineTaskActive(tasks, novelId, false),
      submitting: outline.isPending,
    });
    return (
      <div className="panel space-y-3 p-6 text-center text-sm text-fg-subtle">
        <p>{canWrite ? t.noOutlineYet : t.empty}</p>
        {operationMessage && (
          <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-status-danger-fg">
            {operationMessage}
          </div>
        )}
        {canWrite && (
          <button
            type="button"
            className="btn mx-auto"
            disabled={outlineState.disabled}
            onClick={() => outline.mutate()}
          >
            {outlineState.busy && <Loader2 size={13} className="animate-spin" />}
            {outlineState.label}
          </button>
        )}
      </div>
    );
  }

  const writeNextState = taskButtonState({
    label: t.writeNextChapter,
    activeLabel: t.generating,
    active: writingActive,
    submitting: write.isPending,
    disabled: !nextWritableId,
  });
  const writeAllState = taskButtonState({
    label: t.writeAllChapters,
    activeLabel: t.generating,
    active: writingActive,
    submitting: write.isPending,
    disabled: !nextWritableId,
  });
  const extendState = taskButtonState({
    label: t.extendChapters,
    activeLabel: t.generating,
    active:
      isChapterOutlineTaskActive(tasks, novelId, true, extendN) ||
      isAnyChapterOutlineTaskActive(tasks, novelId),
    submitting: extend.isPending,
  });
  const extractState = taskButtonState({
    label: `${t.extractEvents} (${selectedReadyForExtraction.length})`,
    activeLabel: t.generating,
    active: selectedExtractionActive,
    submitting: extract.isPending,
    disabled: selectedReadyForExtraction.length === 0,
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {canWrite && (
          <button
            type="button"
            className="btn"
            disabled={writeNextState.disabled}
            onClick={() => write.mutate({ next: true })}
          >
            {writeNextState.busy && <Loader2 size={13} className="animate-spin" />}
            {writeNextState.label}
          </button>
        )}
        {canWrite && (
          <button
            type="button"
            className="btn"
            disabled={writeAllState.disabled}
            onClick={() => write.mutate({ all: true })}
          >
            {writeAllState.busy && <Loader2 size={13} className="animate-spin" />}
            {writeAllState.label}
          </button>
        )}
        {canWrite && (
          <div className="flex items-center gap-1.5 text-xs text-fg-muted">
            <span>{t.uiExtendChaptersCount}</span>
            <input
              type="number"
              className="input w-16 text-center"
              min={1}
              value={extendN}
              onChange={(e) => setExtendN(Math.max(1, Number(e.target.value)))}
            />
            <span className="mr-0.5">{t.uiExtendChaptersUnit}</span>
            <button
              type="button"
              className="btn"
              disabled={extendState.disabled}
              onClick={() => extend.mutate()}
            >
              {extendState.busy && <Loader2 size={13} className="animate-spin" />}
              {extendState.label}
            </button>
          </div>
        )}
        <button
          type="button"
          className="btn ml-auto"
          disabled={extractState.disabled}
          onClick={async () => {
            const hasConfirmedEvent = (existingEvents.data?.events ?? []).some(
              (event) => event.confirmState === "confirmed" || event.confirmState === "edited",
            );
            if (hasConfirmedEvent && !(await confirm(t.regenerateConfirm))) return;
            extract.mutate(selectedReadyForExtraction);
          }}
        >
          {extractState.busy && <Loader2 size={13} className="animate-spin" />}
          {extractState.label}
        </button>
      </div>

      {operationMessage && (
        <div className="panel border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      <WorkspaceAuxiliary panel="context">
        <details onToggle={(event) => setShowMemory(event.currentTarget.open)}>
          <summary className="cursor-pointer text-sm">{t.storyMemory}</summary>
          {showMemory && <MemoryPanel projectId={projectId} />}
        </details>
      </WorkspaceAuxiliary>

      {isStreaming(outlineStream) && (
        <div className="panel result-surface p-3">
          <StreamingItemList
            items={outlineStream?.items ?? []}
            renderItem={(item) => {
              const row = item as { title?: string; outline?: string };
              return (
                <div>
                  <span className="text-fg">{row.title}</span>
                  {row.outline && <span className="text-fg-subtle"> â€” {row.outline}</span>}
                </div>
              );
            }}
          />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <OutlineSidebar
          chapters={chapters.map((chapter) => ({
            id: chapter.id,
            title: chapter.title,
            index: chapter.index,
          }))}
          activeChapterId={open ?? undefined}
          onSelect={(chapterId) => {
            setAnchor({ stageId: "novel", objectKind: "chapter", objectId: chapterId });
            setOpen(open === chapterId ? null : chapterId);
          }}
          onReorder={(orderedChapterIds) => {
            void api(`/api/projects/${projectId}/novel/chapters/reorder`, {
              method: "POST",
              json: { orderedChapterIds },
            })
              .then(() => onChanged())
              .catch((error) => setOperationMessage(taskSubmissionErrorMessage(error, t)));
          }}
        />
        <div className="panel min-w-0 overflow-x-auto">
          <div className="min-w-[660px] divide-y divide-edge">
            <div className="flex items-center gap-3 bg-surface px-4 py-2 text-xs text-fg-muted">
              <span className="w-4" aria-label={t.selectAllRows} />
              <span className="w-10">#</span>
              <span className="min-w-0 flex-1">{t.uiChapterTitle}</span>
              <span className="w-12 text-right">{t.uiWordCount}</span>
              {canWrite && <span className="w-20">{t.uiWritingState}</span>}
              <span className="w-20">{t.uiExtractionState}</span>
              {canWrite && <span className="w-24">{t.uiActions}</span>}
            </div>
            {chapters.map((c) => {
              const chapterWriteActive =
                isActiveGenerationState(c.writeState) || isChapterWritingTaskActive(tasks, c.id);
              const chapterExtractionActive =
                isActiveGenerationState(c.eventState) ||
                isChapterEventExtractionTaskActive(tasks, c.id);
              const writeChapterState = taskButtonState({
                label: t.writeChapter,
                activeLabel: t.generating,
                active: chapterWriteActive,
                submitting: write.isPending,
                disabled: c.id !== nextWritableId,
              });
              const reworkSubmitState = taskButtonState({
                label: t.reworkChapter,
                activeLabel: t.generating,
                active: chapterWriteActive,
                submitting: write.isPending,
                disabled: !reworkText.trim(),
              });
              return (
                <div key={c.id} id={`chapter-${c.id}`} className="px-4 py-2 text-sm">
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      aria-label={c.title}
                      className="w-4 shrink-0"
                      checked={selected.includes(c.id)}
                      disabled={chapterExtractionActive}
                      onChange={(e) =>
                        setSelected((prev) =>
                          e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id),
                        )
                      }
                    />
                    <span className="w-10 text-fg-subtle">#{c.index + 1}</span>
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-fg hover:text-fg-heading"
                      onClick={() => {
                        setAnchor({ stageId: "novel", objectKind: "chapter", objectId: c.id });
                        setOpen(open === c.id ? null : c.id);
                      }}
                    >
                      {c.title}
                    </button>
                    <span className="w-12 shrink-0 text-right text-xs text-fg-subtle">
                      {c.wordCount ?? 0}
                    </span>
                    {canWrite && (
                      <span className="w-20 shrink-0" aria-label={t.uiWritingState}>
                        <StateChip state={c.writeState} error={c.writeError} showSpinner />
                      </span>
                    )}
                    <span className="w-20 shrink-0" aria-label={t.uiExtractionState}>
                      <StateChip state={c.eventState} error={c.eventError} showSpinner />
                    </span>
                    {canWrite &&
                      (c.writeState === "succeeded" ? (
                        <button
                          type="button"
                          className="btn-ghost w-24 shrink-0"
                          disabled={write.isPending || chapterWriteActive}
                          onClick={() => {
                            setReworkText("");
                            setReworkId(reworkId === c.id ? null : c.id);
                          }}
                        >
                          {t.reworkChapter}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn w-24 shrink-0"
                          disabled={writeChapterState.disabled}
                          onClick={() => write.mutate({ chapterIds: [c.id] })}
                        >
                          {writeChapterState.busy && <Loader2 size={12} className="animate-spin" />}
                          {writeChapterState.label}
                        </button>
                      ))}
                  </div>
                  {reworkId === c.id && (
                    <div className="mt-2 flex gap-2">
                      <input
                        className="input flex-1"
                        placeholder={t.reworkPlaceholder}
                        value={reworkText}
                        onChange={(e) => setReworkText(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn"
                        disabled={reworkSubmitState.disabled}
                        onClick={() =>
                          write.mutate({ chapterIds: [c.id], instruction: reworkText.trim() })
                        }
                      >
                        {reworkSubmitState.busy && <Loader2 size={12} className="animate-spin" />}
                        {reworkSubmitState.label}
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => setReworkId(null)}>
                        {t.cancel}
                      </button>
                    </div>
                  )}
                  {open === c.id && (
                    <div className="result-surface mt-2 space-y-2 rounded-xl p-3">
                      {c.outline && (
                        <p className="result-content text-xs">
                          <span className="text-fg-subtle">{t.chapterOutline}: </span>
                          {c.outline}
                        </p>
                      )}
                      <ChapterContent
                        projectId={projectId}
                        chapterId={c.id}
                        fallback={c.content}
                        sourceFocus={sourceFocus?.chapterId === c.id ? sourceFocus : null}
                      />
                      <ChapterEventsStream chapterId={c.id} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {dialog}
    </div>
  );
}

/** Incremental reveal of adaptation events as the extraction worker streams. */
function ChapterEventsStream({ chapterId }: { chapterId: string }) {
  const stream = useGenerationStream(`events:${chapterId}`);
  if (!isStreaming(stream)) return null;
  return (
    <StreamingItemList
      items={stream?.items ?? []}
      renderItem={(item) => {
        const row = item as { coreEvent?: string; characters?: string[] };
        return (
          <div>
            <span className="text-fg">{row.coreEvent}</span>
            {row.characters && row.characters.length > 0 && (
              <span className="text-fg-subtle"> ï¼ˆ{row.characters.join("ã€")}ï¼‰</span>
            )}
          </div>
        );
      }}
    />
  );
}

function ChapterContent({
  projectId,
  chapterId,
  fallback,
  sourceFocus,
}: {
  projectId: string;
  chapterId: string;
  fallback?: string;
  sourceFocus: SourceFocus | null;
}) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLParagraphElement>(null);
  const chapter = useQuery({
    queryKey: ["chapter", projectId, chapterId],
    queryFn: () => api<{ chapter: ChapterRow }>(`/api/projects/${projectId}/chapters/${chapterId}`),
    staleTime: 5 * 60_000,
  });
  const stream = useGenerationStream(`chapter:${chapterId}`);
  const content = chapter.data?.chapter.content ?? fallback ?? "";
  useEffect(() => {
    if (!sourceFocus || !contentRef.current || !content) return;
    contentRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [content, sourceFocus]);
  // While the worker streams prose, show it live (read-only) instead of the
  // stale/empty committed content; settle back to committed text on completion.
  if (isStreaming(stream)) {
    return <StreamingTextView text={stream?.text ?? ""} className="text-sm" plain />;
  }
  if (chapter.isLoading && !content) {
    return <LoadingPanel label={t.loading} className="min-h-24" />;
  }
  return (
    <p ref={contentRef} className="result-content whitespace-pre-wrap text-sm">
      {content ? (
        renderSourceFocus(content, sourceFocus)
      ) : (
        <span className="text-fg-subtle">-</span>
      )}
    </p>
  );
}

function renderSourceFocus(content: string, focus: SourceFocus | null) {
  if (!focus) return content;
  const start = Math.max(0, Math.min(content.length, focus.start));
  const end = Math.max(start, Math.min(content.length, focus.end));
  return (
    <>
      {content.slice(0, start)}
      <mark
        className="rounded-mark bg-status-warning-soft text-status-warning-fg"
        data-source-highlight
      >
        {content.slice(start, end)}
      </mark>
      {content.slice(end)}
    </>
  );
}

function MemoryPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const memory = useQuery({
    queryKey: ["novelMemory", projectId],
    queryFn: () => api<{ memory: MemoryRow | null }>(`/api/projects/${projectId}/novel/memory`),
  });
  const m = memory.data?.memory;
  if (!m) return <div className="panel p-3 text-xs text-fg-subtle">-</div>;
  const kf = (m.keyFacts ?? {}) as {
    characters?: Record<string, string>;
    openThreads?: string[];
    foreshadow?: string[];
    timeline?: string[];
    canon?: string[];
  };
  const charLines = Object.entries(kf.characters ?? {});
  const factGroups: [string, string[]][] = [
    [t.memoryOpenThreads, kf.openThreads ?? []],
    [t.memoryForeshadow, kf.foreshadow ?? []],
    [t.memoryTimeline, kf.timeline ?? []],
    [t.memoryCanon, kf.canon ?? []],
  ];
  return (
    <div className="panel result-surface result-content space-y-3 p-3 text-xs">
      <div>
        <div className="mb-1 text-fg-subtle">{t.memorySynopsis}</div>
        <p className="whitespace-pre-wrap break-words text-fg-muted">{m.rollingSynopsis || "-"}</p>
      </div>
      {charLines.length > 0 && (
        <div>
          <div className="mb-1 text-fg-subtle">{t.memoryCharacters}</div>
          <ul className="space-y-0.5 text-fg-muted">
            {charLines.map(([name, state]) => (
              <li key={name} className="break-words">
                <span className="text-fg-muted">{name}: </span>
                {String(state)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {factGroups.map(
        ([label, items]) =>
          items.length > 0 && (
            <div key={label}>
              <div className="mb-1 text-fg-subtle">{label}</div>
              <ul className="list-disc space-y-0.5 pl-4 text-fg-muted">
                {items.map((it) => (
                  <li key={it} className="break-words">
                    {it}
                  </li>
                ))}
              </ul>
            </div>
          ),
      )}
    </div>
  );
}

/* éˆ¹â‚¬éˆ¹â‚¬ Events sheet éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬ */

function EventsSheet({
  projectId,
  events,
  onSourceFocus,
}: {
  projectId: string;
  events: EventRow[];
  onSourceFocus: (focus: SourceFocus) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [editedCoreEvent, setEditedCoreEvent] = useState("");
  // Tracks opt-outs rather than opt-ins so newly extracted pending events
  // default to selected without needing to sync ids into state on load.
  const [deselectedIds, setDeselectedIds] = useState<Set<string>>(new Set());
  const [confirmingAll, setConfirmingAll] = useState(false);

  const pendingIds = events
    .filter((event) => event.confirmState === "pending")
    .map((event) => event.id);
  const selectedPendingIds = pendingIds.filter((id) => !deselectedIds.has(id));
  const allPendingSelected =
    pendingIds.length > 0 && selectedPendingIds.length === pendingIds.length;

  function toggleEventSelected(eventId: string) {
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  }

  function toggleSelectAll() {
    setDeselectedIds(allPendingSelected ? new Set(pendingIds) : new Set());
  }

  async function confirmSelectedEvents() {
    if (selectedPendingIds.length === 0) return;
    setConfirmingAll(true);
    try {
      await Promise.all(selectedPendingIds.map((eventId) => updateEvent(eventId, "confirm")));
      setDeselectedIds(new Set());
    } finally {
      setConfirmingAll(false);
    }
  }

  async function updateEvent(
    eventId: string,
    action: "confirm" | "reject" | "unreject" | "edit",
    changes?: { coreEvent?: string },
  ) {
    await api(`/api/projects/${projectId}/events/${eventId}`, {
      method: "PATCH",
      json: { action, ...changes },
    });
    await queryClient.invalidateQueries({ queryKey: ["events", projectId] });
    setEditingEventId(null);
  }

  function showSource(event: EventRow) {
    const result = evaluateSourceAnchor(
      event.chapterContent ?? "",
      event.sourceStart === null || event.sourceEnd === null
        ? null
        : {
            sourceStart: event.sourceStart,
            sourceEnd: event.sourceEnd,
            sourceQuote: event.sourceQuote,
          },
    );
    const statusMessage =
      result.status === "valid"
        ? `${t.sourceAnchorValid}: ${result.start}-${result.end}`
        : result.status === "missing"
          ? t.sourceAnchorMissing
          : `${t.sourceAnchorStale}: ${result.matches}`;
    setMessage(statusMessage);
    if (result.status === "valid") {
      onSourceFocus({ chapterId: event.chapterId, start: result.start, end: result.end });
    } else if (result.status === "stale" && result.suggestion) {
      onSourceFocus({
        chapterId: event.chapterId,
        start: result.suggestion.start,
        end: result.suggestion.end,
      });
    }
  }

  async function sendConfirmedEventsToScript() {
    const pending = events.filter((event) => event.confirmState === "pending");
    if (pending.length > 0 && !(await confirm(t.sendPendingConfirm))) return;
    const accepted = events.filter(
      (event) => event.confirmState === "confirmed" || event.confirmState === "edited",
    );
    setMessage(`${t.sendToScript}: ${accepted.length}`);
    router.push(`/p/${projectId}/script?novelEvents=confirmed`);
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        {pendingIds.length > 0 ? (
          <label className="flex items-center gap-2 text-xs text-fg-muted">
            <input type="checkbox" checked={allPendingSelected} onChange={toggleSelectAll} />
            <span>
              {t.eventSelectAll} ({selectedPendingIds.length}/{pendingIds.length})
            </span>
          </label>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="btn-ghost"
            disabled={selectedPendingIds.length === 0 || confirmingAll}
            onClick={() => void confirmSelectedEvents()}
          >
            {t.eventConfirmAll} ({selectedPendingIds.length})
          </button>
          <button type="button" className="btn" onClick={() => void sendConfirmedEventsToScript()}>
            {t.sendToScript}
          </button>
        </div>
      </div>
      {message && <output className="text-xs text-fg-subtle">{message}</output>}
      <div className="panel result-surface result-structured overflow-x-auto">
        <table className="compact-table w-full text-left text-xs">
          <thead className="text-fg-subtle">
            <tr>
              <th className="px-3 py-2 font-medium" aria-label={t.eventSelectAll} />
              {[
                t.chapters,
                t.events,
                t.characters,
                t.eventCore,
                t.plotRelevance,
                t.informationDensity,
                t.durationSecondsShort,
                t.emotionalIntensity,
                t.adaptationValue,
                t.status,
              ].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-edge">
            {events.map((event) => (
              <tr key={event.id}>
                <td className="px-3 py-2">
                  {event.confirmState === "pending" && (
                    <input
                      type="checkbox"
                      checked={!deselectedIds.has(event.id)}
                      onChange={() => toggleEventSelected(event.id)}
                      aria-label={`${t.eventConfirm}: ${event.coreEvent}`}
                    />
                  )}
                </td>
                <td className="px-3 py-2">
                  {event.chapterIndex !== undefined ? `#${event.chapterIndex + 1} ` : ""}
                  {event.chapterTitle}
                </td>
                <td className="px-3 py-2 text-fg-subtle">
                  {event.eventIndex !== undefined ? event.eventIndex + 1 : ""}
                </td>
                <td className="px-3 py-2">{event.characters.join(", ")}</td>
                <td className="px-3 py-2 text-fg">
                  {editingEventId === event.id ? (
                    <input
                      className="input min-w-48 px-2 py-1 text-xs"
                      value={editedCoreEvent}
                      onChange={(inputEvent) => setEditedCoreEvent(inputEvent.target.value)}
                    />
                  ) : (
                    event.coreEvent
                  )}
                </td>
                <td className="px-3 py-2">{event.mainPlotRelevance}</td>
                <td className="px-3 py-2">{event.informationDensity}</td>
                <td className="px-3 py-2">{event.estimatedDurationSec}</td>
                <td className="px-3 py-2">{event.emotionalIntensity}</td>
                <td className="px-3 py-2">{event.adaptationValue}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-1">
                    {event.confirmState === "pending" && (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void updateEvent(event.id, "confirm")}
                      >
                        {t.eventConfirm}
                      </button>
                    )}
                    {editingEventId === event.id ? (
                      <>
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() =>
                            void updateEvent(event.id, "edit", {
                              coreEvent: editedCoreEvent.trim(),
                            })
                          }
                          disabled={!editedCoreEvent.trim()}
                        >
                          {t.eventEditSave}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => setEditingEventId(null)}
                        >
                          {t.cancel}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => {
                          setEditingEventId(event.id);
                          setEditedCoreEvent(event.coreEvent);
                        }}
                      >
                        {t.eventEdit}
                      </button>
                    )}
                    {event.confirmState !== "rejected" && (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void updateEvent(event.id, "reject")}
                      >
                        {t.eventReject}
                      </button>
                    )}
                    {event.confirmState === "rejected" && (
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void updateEvent(event.id, "unreject")}
                      >
                        {t.eventConfirm}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={event.sourceStart === null || event.sourceEnd === null}
                      onClick={() => showSource(event)}
                    >
                      {t.sourceAnchorJump}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {events.length === 0 && (
              <tr>
                <td colSpan={11} className="px-3 py-6 text-center text-fg-subtle">
                  {t.empty}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* éˆ¹â‚¬éˆ¹â‚¬ shared bits éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬éˆ¹â‚¬ */

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-28 shrink-0 text-fg-subtle">{label}</span>
      <span className="text-fg">{children}</span>
    </div>
  );
}
