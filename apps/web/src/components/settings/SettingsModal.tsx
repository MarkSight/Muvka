"use client";

import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import {
  DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
  PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY,
} from "@/lib/server/exportFilename";
import {
  DEFAULT_VIDEO_RATIO,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
  calculateVideoDimensions,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Brain,
  FolderCog,
  HardDrive,
  KeyRound,
  Layers,
  Palette,
  Route,
  Server,
  Settings2,
  Wallet,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ClassifiedConnections } from "./ClassifiedConnections";
import { AccountSection, CommerceSection } from "./CommerceSection";
import { GeneralSection } from "./GeneralSection";
import { MemorySection } from "./MemorySection";
import { ModelPicker } from "./ModelPicker";
import { PersonaSection } from "./PersonaSection";
import { ScenariosSection } from "./ScenariosSection";
import { SkillRoutesSection } from "./SkillRoutesSection";
import { UsageSection } from "./UsageSection";
import { pickerValueToStoredTextModel, storedTextModelToPickerValue } from "./modelPickerState";

type Section =
  | "general"
  | "project"
  | "persona"
  | "memory"
  | "connections"
  | "services"
  | "scenarios"
  | "skillRoutes"
  | "storage"
  | "commerce"
  | "account"
  | "usage";

/**
 * Unified settings entry point, shown as a popup with internal left-side
 * section navigation. Project-bound comic-drama settings live under
 * "Project"; model selection — including the sub-agent model — lives ONLY in
 * the admin "Model Services" tab so there is a single global source of truth.
 *
 * "API Connections" (D-003) is ONE tab for every signed-in user, always on
 * the personal scope — there is no official/personal switch to reason about.
 * Admin-only system tabs (services, scenarios, skill routes, storage) are
 * hidden from non-admins entirely (the API would 403 them anyway).
 */
export function SettingsModal({
  projectId,
  open,
  onClose,
}: {
  projectId?: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const dialogRef = useModalDialog(open, onClose);
  const [section, setSection] = useState<Section>(projectId ? "project" : "connections");
  // D-005/D-016: admin gating reads the shared identity owner (full DTO) instead
  // of a modal-local `["me"]` query typed as a narrow `{id,name,locale,role}`.
  const me = useCurrentUser();
  if (!open) return null;
  const isAdmin = me.data?.user?.role === "admin";

  const sections: { id: Section; label: string; icon: typeof FolderCog }[] = [
    { id: "general", label: t.generalSection, icon: Settings2 },
    ...(projectId ? [{ id: "project" as const, label: t.projectSettings, icon: FolderCog }] : []),
    ...(projectId ? [{ id: "persona" as const, label: t.personaSection, icon: Palette }] : []),
    ...(projectId ? [{ id: "memory" as const, label: t.memorySection, icon: Brain }] : []),
    { id: "connections", label: commerceText(locale, "apiConnections"), icon: KeyRound },
    { id: "account", label: commerceText(locale, "accountSection"), icon: Wallet },
    ...(isAdmin
      ? [
          {
            id: "commerce" as const,
            label: commerceText(locale, "commerceSection"),
            icon: BarChart3,
          },
        ]
      : []),
    ...(isAdmin
      ? [
          { id: "services" as const, label: t.modelServices, icon: Server },
          { id: "scenarios" as const, label: t.scenariosSection, icon: Layers },
          { id: "skillRoutes" as const, label: t.skillRoutesSection, icon: Route },
          { id: "storage" as const, label: t.storage, icon: HardDrive },
        ]
      : []),
    ...(projectId ? [{ id: "usage" as const, label: t.usage, icon: BarChart3 }] : []),
  ];
  const activeSection = sections.some((item) => item.id === section) ? section : "connections";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/60"
        onClick={onClose}
        aria-label={t.close}
      />
      <dialog
        ref={dialogRef}
        className="panel relative z-10 flex h-[80vh] w-[min(640px,100vw-32px)] overflow-hidden max-md:h-[92vh] max-md:w-[98vw] max-md:flex-col"
        aria-label={t.settings}
      >
        <nav className="w-44 shrink-0 space-y-1 border-r border-edge bg-surface/50 p-3 max-md:flex max-md:w-full max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:border-b max-md:border-r-0 max-md:p-2">
          <div className="mb-2 flex items-center justify-between px-2 max-md:mb-0 max-md:hidden">
            <span className="text-sm font-medium text-white">{t.settings}</span>
          </div>
          {sections.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              className={`flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-left text-sm ${
                activeSection === id
                  ? "bg-accent-soft text-accent-fg"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setSection(id)}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </nav>
        <div className="relative min-w-0 flex-1 overflow-y-auto p-5">
          <button
            type="button"
            className="absolute right-3 top-3 rounded-full p-1.5 text-zinc-500 hover:bg-hover hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={22} />
          </button>
          {activeSection === "general" && <GeneralSection />}
          {activeSection === "project" && projectId && <ProjectSection projectId={projectId} />}
          {activeSection === "persona" && projectId && <PersonaSection projectId={projectId} />}
          {activeSection === "memory" && projectId && <MemorySection projectId={projectId} />}
          {activeSection === "connections" && <ConnectionsSection />}
          {activeSection === "services" && isAdmin && <ServicesSection />}
          {activeSection === "scenarios" && isAdmin && <ScenariosSection />}
          {activeSection === "skillRoutes" && isAdmin && <SkillRoutesSection />}
          {activeSection === "storage" && isAdmin && <StorageSection />}
          {activeSection === "commerce" && isAdmin && <CommerceSection />}
          {activeSection === "account" && <AccountSection />}
          {activeSection === "usage" && projectId && <UsageSection projectId={projectId} />}
        </div>
      </dialog>
    </div>
  );
}

/* ── Project (project-bound comic-drama settings) ─────────────────────── */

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
}

function ProjectSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Partial<Project>>({});
  const [exportFilenameTemplate, setExportFilenameTemplate] = useState(
    DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
  );
  const exportTemplateStorageKey = `${PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY}:${projectId}`;

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: Project }>(`/api/projects/${projectId}`),
  });
  useEffect(() => {
    if (project.data) setForm(project.data.project);
  }, [project.data]);
  useEffect(() => {
    const stored = window.localStorage.getItem(exportTemplateStorageKey);
    setExportFilenameTemplate(stored || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE);
  }, [exportTemplateStorageKey]);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}`, {
        method: "PATCH",
        json: {
          name: form.name,
          intro: form.intro,
        },
      }),
    onSuccess: () => {
      if (form.projectType === "game_promo") {
        window.localStorage.setItem(
          exportTemplateStorageKey,
          exportFilenameTemplate.trim() || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
        );
      }
      return queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveProjectSettings;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-project-save" });
    },
  });

  function set<K extends keyof Project>(key: K, value: Project[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  return (
    <div className="space-y-4">
      <h2 className="text-base font-medium text-white">{t.projectSettings}</h2>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label={t.projectName}>
          <input
            className="input"
            value={form.name ?? ""}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field label={t.projectIntro}>
          <textarea
            className="input min-h-24 resize-y"
            value={form.intro ?? ""}
            onChange={(e) => set("intro", e.target.value)}
          />
        </Field>
        <Field label={t.episodeCount}>
          <div className="flex gap-2">
            <input
              className="input disabled:opacity-60"
              type="number"
              min={1}
              disabled
              value={form.episodeCount ?? 60}
            />
          </div>
        </Field>
        <Field label={t.episodeDurationSec}>
          <div className="flex gap-2">
            <input
              className="input disabled:opacity-60"
              type="number"
              min={15}
              disabled
              value={form.episodeDurationSec ?? 90}
            />
          </div>
        </Field>
        <Field label={t.videoRatio}>
          <div className="flex gap-2">
            <select
              className="input disabled:opacity-60"
              disabled
              value={form.videoRatio ?? DEFAULT_VIDEO_RATIO}
            >
              {VIDEO_RATIO_OPTIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
        </Field>
        <Field label={t.resolution}>
          <div className="flex gap-2">
            <select
              className="input disabled:opacity-60"
              disabled
              value={normalizeResolution(form.imageQuality)}
            >
              {RESOLUTION_OPTIONS.map((q) => (
                <option key={q} value={q}>
                  {q}
                </option>
              ))}
            </select>
          </div>
        </Field>
        {form.projectType === "game_promo" && (
          <div className="col-span-2">
            <Field label={t.settingsExportFilenameTemplate}>
              <input
                className="input w-full font-mono text-xs"
                aria-label={t.settingsExportFilenameTemplate}
                value={exportFilenameTemplate}
                placeholder={DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE}
                onChange={(e) => setExportFilenameTemplate(e.target.value)}
              />
              <p className="mt-1 text-xs text-zinc-500">
                {t.settingsExportFilenameHint.replace("{gameName}", "{gameName}")}
              </p>
            </Field>
          </div>
        )}
      </div>
      <p className="text-xs text-zinc-500">
        {t.lockedAfterCreate} {t.outputSize}: {formatDimensions(form.videoRatio, form.imageQuality)}
      </p>
      <p className="text-xs text-zinc-500">{t.projectModelsMovedHint}</p>

      {form.projectType === "game_promo" && (
        <Link className="btn-ghost inline-flex" href={`/p/${projectId}/skills`}>
          {t.skills}
        </Link>
      )}

      <button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>
        {t.save}
      </button>
    </div>
  );
}

/* ── Model Connections (global) ───────────────────────────────────────── */

function ConnectionsSection() {
  // D-001: the classified view is the connection surface — four category
  // tabs, per-category cards, search/filter and the add drawer. There is a
  // single scope: everyone manages their own personal connections.
  return <ClassifiedConnections />;
}

/* ── Model Services (global default bindings) ─────────────────────────── */

interface Binding {
  kind: string;
  slot: string;
  providerId: string;
  modelName: string;
}

interface AgentSettings {
  subagentModel: string | null;
  compressionThreshold: number;
  keepRecent: number;
  idleAfterMs: number;
  maxToolRounds: number;
}

function ServicesSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const ffmpeg = useQuery({
    queryKey: ["ffmpeg-runtime"],
    queryFn: () =>
      api<{ available: boolean; version?: string; code?: string }>("/api/settings/ffmpeg"),
  });
  const bindings = useQuery({
    queryKey: ["bindings"],
    queryFn: () => api<{ bindings: Binding[] }>("/api/settings/bindings"),
  });
  const save = useMutation({
    mutationFn: (body: Binding) => api("/api/settings/bindings", { method: "PUT", json: body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["bindings"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveBinding;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-binding-save" });
    },
  });

  // The sub-agent model is the ONLY other model knob; it lives here too so all
  // model selection is on one page. Persisted via the agent settings endpoint
  // (a partial PUT that merges — orchestration params keep their values).
  const agentSettings = useQuery({
    queryKey: ["agent-settings"],
    queryFn: () => api<{ settings: AgentSettings }>("/api/settings/agent"),
  });
  const saveSubagent = useMutation({
    mutationFn: (subagentModel: string | null) =>
      api("/api/settings/agent", { method: "PUT", json: { subagentModel } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["agent-settings"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveSubAgentModel;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-subagent-save" });
    },
  });

  const kinds = [
    { kind: "text" as const, label: t.slot_text },
    { kind: "image" as const, label: t.slot_image },
    { kind: "video" as const, label: t.slot_video },
    { kind: "tts" as const, label: t.slot_tts },
  ];

  return (
    <div className="space-y-3">
      <h2 className="text-base font-medium text-white">{t.modelServices}</h2>
      <p className="text-xs text-zinc-500">{t.modelServicesHint}</p>
      <div className="space-y-2">
        {kinds.map(({ kind, label }) => {
          const current = bindings.data?.bindings.find(
            (b) => b.kind === kind && b.slot === "default",
          );
          return (
            <div key={kind} className="flex items-center gap-3">
              <span className="w-28 shrink-0 text-xs text-zinc-400">{label}</span>
              <div className="flex-1">
                <ModelPicker
                  kind={kind}
                  value={
                    current
                      ? { providerId: current.providerId, modelName: current.modelName }
                      : null
                  }
                  onChange={(next) =>
                    save.mutate({
                      kind,
                      slot: "default",
                      providerId: next.providerId,
                      modelName: next.modelName,
                    })
                  }
                />
              </div>
            </div>
          );
        })}
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-xs text-zinc-400">{t.subagentModel}</span>
          <div className="flex-1">
            <ModelPicker
              kind="text"
              value={storedTextModelToPickerValue(agentSettings.data?.settings.subagentModel)}
              onChange={(next) => saveSubagent.mutate(pickerValueToStoredTextModel(next))}
            />
          </div>
        </div>
      </div>
      <p className="text-xs text-zinc-500">{t.subagentModelHint}</p>
      <div className="rounded-xl border border-edge bg-surface/40 p-3 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="text-zinc-400">{t.compositorStatus}</span>
          <span
            className={ffmpeg.data?.available ? "text-status-success-fg" : "text-status-warning-fg"}
          >
            {ffmpeg.data?.available
              ? `${t.compositorAvailable} · ${ffmpeg.data.version}`
              : t.compositorUnavailable}
          </span>
        </div>
        {!ffmpeg.data?.available && <p className="mt-1 text-zinc-500">{t.compositorInstallHint}</p>}
      </div>
    </div>
  );
}

/* ── Storage (local object storage for generated media) ───────────────── */

interface StorageStats {
  root: string;
  default: string;
  categories: { category: string; files: number; bytes: number }[];
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

function StorageSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [root, setRoot] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  const data = useQuery({
    queryKey: ["storage"],
    queryFn: () => api<StorageStats>("/api/settings/storage"),
  });

  const saveRoot = useMutation({
    mutationFn: (value: string) =>
      api("/api/settings/storage", { method: "PUT", json: { root: value } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["storage"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveStorageRoot;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-storage-root" });
    },
  });

  const clear = useMutation({
    mutationFn: (category: string) =>
      api("/api/settings/storage/clear", { method: "POST", json: { category } }),
    onSuccess: () => {
      setConfirm(null);
      queryClient.invalidateQueries({ queryKey: ["storage"] });
      queryClient.invalidateQueries({ queryKey: ["assets"] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToClearStorage;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-storage-clear" });
    },
  });

  const catLabel = (c: string) => (t as Record<string, string>)[`cat_${c}`] ?? c;
  const rootValue = root ?? data.data?.root ?? "";

  return (
    <div className="space-y-4">
      <h2 className="text-base font-medium text-white">{t.storage}</h2>

      <Field label={t.storageRoot}>
        <div className="flex gap-2">
          <input
            className="input flex-1 font-mono text-xs"
            value={rootValue}
            placeholder={data.data?.default}
            onChange={(e) => setRoot(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={saveRoot.isPending || rootValue.trim() === ""}
            onClick={() => saveRoot.mutate(rootValue)}
          >
            {t.save}
          </button>
        </div>
        <p className="text-xs text-zinc-500">
          {t.storageRootHint} <span className="font-mono">{data.data?.default}</span>
        </p>
      </Field>

      <div className="divide-y divide-edge rounded-xl border border-edge">
        {(data.data?.categories ?? []).map((c) => (
          <div key={c.category} className="flex items-center gap-3 px-3 py-2 text-sm">
            <span className="w-32 shrink-0 font-medium text-zinc-200">{catLabel(c.category)}</span>
            <span className="flex-1 text-xs text-zinc-500">
              {c.files} {t.files} · {formatBytes(c.bytes)}
            </span>
            <button
              type="button"
              className="btn-ghost btn-xs text-status-danger-fg disabled:opacity-40"
              disabled={c.files === 0 || clear.isPending}
              onClick={() => setConfirm(c.category)}
            >
              {t.clear}
            </button>
          </div>
        ))}
      </div>

      {confirm && (
        <ConfirmDialog
          title={t.clearConfirmTitle}
          body={`${t.clearConfirmBody} "${catLabel(confirm)}"`}
          confirmLabel={t.clear}
          pending={clear.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => clear.mutate(confirm)}
        />
      )}
    </div>
  );
}

/** Centered confirm modal used for destructive actions (clearing storage). */
function ConfirmDialog({
  title,
  body,
  confirmLabel,
  pending,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/60"
        onClick={onCancel}
        aria-label={t.cancel}
      />
      <div className="panel relative z-10 w-80 space-y-3 p-4">
        <h3 className="text-sm font-medium text-white">{title}</h3>
        <p className="text-xs text-zinc-400">{body}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost btn-xs" onClick={onCancel}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-xs"
            disabled={pending}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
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

function formatDimensions(ratio: string | undefined, resolution: string | undefined): string {
  const dimensions = calculateVideoDimensions(ratio, resolution);
  return `${dimensions.width} x ${dimensions.height}`;
}
