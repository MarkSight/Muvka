"use client";

import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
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
  Plug,
  Route,
  Server,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { MemorySection } from "./MemorySection";
import { ModelPicker } from "./ModelPicker";
import { PersonaSection } from "./PersonaSection";
import { ScenariosSection } from "./ScenariosSection";
import { SkillRoutesSection } from "./SkillRoutesSection";
import { UsageSection } from "./UsageSection";
import { connectionPresentation } from "./connectionPresentation";
import {
  modelDisplayName,
  modelKindLabel,
  providerDescription,
  providerInputLabel,
  providerInputPlaceholder,
} from "./modelDisplay";
import { pickerValueToStoredTextModel, storedTextModelToPickerValue } from "./modelPickerState";
import { providerInputAttributes } from "./providerInputState";

type Section =
  | "project"
  | "persona"
  | "memory"
  | "myConnections"
  | "connections"
  | "services"
  | "scenarios"
  | "skillRoutes"
  | "storage"
  | "usage";

interface CurrentUser {
  id: string;
  name: string;
  locale: string;
  role: string;
}

/**
 * Unified settings entry point, shown as a popup with internal left-side
 * section navigation. Project-bound comic-drama settings live under
 * "Project"; everything else (connections, model services) is global. Model
 * selection — including the sub-agent model — lives ONLY in "Model Services"
 * so there is a single global source of truth (no project/agent model tiers).
 *
 * "My Connections" (personal provider keys, visible to any signed-in user) is
 * distinct from the admin-only system "Connections"/"Model Services" tabs —
 * see docs/designs/2026-08-20-用户绑定LLM连接隔离.md. Non-admins never see the
 * system tabs at all (the API would 403 them anyway).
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
  const { t } = useI18n();
  const dialogRef = useModalDialog(open);
  const [section, setSection] = useState<Section>(projectId ? "project" : "myConnections");
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api<{ user: CurrentUser | null }>("/api/auth/me"),
    enabled: open,
  });
  if (!open) return null;
  const isAdmin = me.data?.user?.role === "admin";

  const sections: { id: Section; label: string; icon: typeof FolderCog }[] = [
    ...(projectId ? [{ id: "project" as const, label: t.projectSettings, icon: FolderCog }] : []),
    ...(projectId ? [{ id: "persona" as const, label: t.personaSection, icon: Palette }] : []),
    ...(projectId ? [{ id: "memory" as const, label: t.memorySection, icon: Brain }] : []),
    { id: "myConnections", label: t.myConnections, icon: KeyRound },
    ...(isAdmin
      ? [
          { id: "connections" as const, label: t.modelConnections, icon: Plug },
          { id: "services" as const, label: t.modelServices, icon: Server },
        ]
      : []),
    { id: "scenarios", label: t.scenariosSection, icon: Layers },
    { id: "skillRoutes", label: t.skillRoutesSection, icon: Route },
    { id: "storage", label: t.storage, icon: HardDrive },
    ...(projectId ? [{ id: "usage" as const, label: t.usage, icon: BarChart3 }] : []),
  ];
  const activeSection = sections.some((item) => item.id === section) ? section : "myConnections";

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.settings}
      className="panel m-auto h-[88dvh] w-[960px] max-w-[96vw] overflow-hidden p-0 backdrop:bg-black/60"
    >
      <div className="flex h-full min-h-0">
        <nav className="w-32 shrink-0 space-y-1 overflow-y-auto border-r border-edge bg-surface/50 p-2 sm:w-44 sm:p-3">
          <div className="mb-2 flex items-center justify-between px-2">
            <span className="text-sm font-semibold text-white">{t.settings}</span>
          </div>
          {sections.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${
                activeSection === id
                  ? "bg-accent/20 text-white"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setSection(id)}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </nav>
        <div className="relative min-w-0 flex-1 overflow-y-auto p-3 pt-10 pb-20 sm:p-5 sm:pt-10 sm:pb-24">
          <button
            type="button"
            className="absolute right-4 top-4 text-zinc-500 hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} />
          </button>
          {activeSection === "project" && projectId && <ProjectSection projectId={projectId} />}
          {activeSection === "persona" && projectId && <PersonaSection projectId={projectId} />}
          {activeSection === "memory" && projectId && <MemorySection projectId={projectId} />}
          {activeSection === "myConnections" && <MyConnectionsSection />}
          {activeSection === "connections" && isAdmin && <ConnectionsSection />}
          {activeSection === "services" && isAdmin && <ServicesSection />}
          {activeSection === "scenarios" && <ScenariosSection />}
          {activeSection === "skillRoutes" && <SkillRoutesSection />}
          {activeSection === "storage" && <StorageSection />}
          {activeSection === "usage" && projectId && <UsageSection projectId={projectId} />}
        </div>
      </div>
    </dialog>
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
  });

  function set<K extends keyof Project>(key: K, value: Project[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-white">{t.projectSettings}</h2>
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

interface ProviderDef {
  id: string;
  name: string;
  description: string;
  inputs: { key: string; label: string; type: string; required: boolean; placeholder: string }[];
  models: { kind: string; name: string; modelName: string }[];
  defaultConcurrency: number;
  defaultRateLimitPerMin: number;
}
interface ProviderConfig {
  providerId: string;
  enabled: boolean;
  setKeys: string[];
  lastTestOk: boolean | null;
  concurrency: number | null;
  rateLimitPerMin: number | null;
}

function ConnectionsSection() {
  const { t } = useI18n();
  return (
    <ConnectionsPanel
      title={t.modelConnections}
      apiBase="/api/providers"
      queryKeyPrefix="providers"
      showPoolLimits
      showComfyFiles
    />
  );
}

/**
 * Personal provider connections — same UI shape as the admin "Connections"
 * tab, scoped to `/api/me/providers/*` so it only ever reads/writes the
 * signed-in user's own rows. No pool-limit fields (personal connections reuse
 * the provider's built-in concurrency/rate defaults, per product decision).
 */
function MyConnectionsSection() {
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-500">{t.myConnectionsHint}</p>
      <ConnectionsPanel
        title={t.myConnections}
        apiBase="/api/me/providers"
        queryKeyPrefix="my-providers"
        showPoolLimits={false}
        showComfyFiles={false}
      />
    </div>
  );
}

function ConnectionsPanel({
  title,
  apiBase,
  queryKeyPrefix,
  showPoolLimits,
  showComfyFiles,
}: {
  title: string;
  apiBase: string;
  queryKeyPrefix: string;
  showPoolLimits: boolean;
  showComfyFiles: boolean;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [testResult, setTestResult] = useState<Record<string, string>>({});

  const data = useQuery({
    queryKey: [queryKeyPrefix],
    queryFn: () => api<{ providers: ProviderDef[]; configs: ProviderConfig[] }>(apiBase),
  });

  const save = useMutation({
    mutationFn: ({ providerId, body }: { providerId: string; body: unknown }) =>
      api(`${apiBase}/${providerId}`, { method: "PUT", json: body }),
    onSuccess: (_, { providerId, body }) => {
      if (body && typeof body === "object" && "inputValues" in body)
        setDrafts((prev) => ({ ...prev, [providerId]: {} }));
      setTestResult((prev) => ({ ...prev, [providerId]: "unknown" }));
      queryClient.invalidateQueries({ queryKey: [queryKeyPrefix] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const test = useMutation({
    mutationFn: (providerId: string) =>
      api<{ status: { state: string; detail: string } }>(`${apiBase}/${providerId}/test`, {
        method: "POST",
      }),
    onSuccess: (result, providerId) => {
      setTestResult((prev) => ({ ...prev, [providerId]: result.status.state }));
      queryClient.invalidateQueries({ queryKey: [queryKeyPrefix] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const configFor = (id: string) => data.data?.configs.find((c) => c.providerId === id);

  return (
    <div className="space-y-3">
      <h2 className="text-base font-semibold text-white">{title}</h2>
      <p className="text-xs text-zinc-500">{t.uiConnectionHint}</p>
      {data.isLoading && <output>{t.loading}</output>}
      {(data.isError || save.isError || test.isError) && (
        <p role="alert" className="text-sm text-red-300">
          {t.operationFailed}
        </p>
      )}
      <div className="divide-y divide-edge rounded-md border border-edge">
        {data.data?.providers.map((provider) => {
          const config = configFor(provider.id);
          const draft = drafts[provider.id] ?? {};
          const isOpen = expanded === provider.id;
          const status = connectionPresentation(config, testResult[provider.id], t);
          return (
            <div key={provider.id}>
              {/* Compact row: name + small description on the same line */}
              <div className="flex w-full items-center gap-3 px-3 py-2 hover:bg-surface/60">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded(isOpen ? null : provider.id)}
                >
                  <span className="text-sm font-medium text-white">{provider.name}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
                    {providerDescription(provider.id, provider.description, t)}
                  </span>
                  <span className="flex w-full flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
                    <span
                      className={`chip py-0 text-[10px] ${
                        config && config.setKeys.length > 0
                          ? "bg-zinc-800 text-zinc-300"
                          : "bg-zinc-900 text-zinc-500 border border-edge"
                      }`}
                    >
                      {status.configuration}
                    </span>
                    <span
                      className={`chip py-0 text-[10px] ${
                        status.connected
                          ? "bg-emerald-950/60 text-emerald-300 border border-emerald-800/50"
                          : status.test === t.disconnected
                            ? "bg-red-950/60 text-red-300 border border-red-800/50"
                            : "bg-zinc-800/60 text-zinc-400"
                      }`}
                    >
                      {status.test}
                    </span>
                    <span
                      className={`chip py-0 text-[10px] ${
                        config?.enabled
                          ? "bg-sky-950/50 text-sky-300 border border-sky-800/50"
                          : "bg-zinc-800/40 text-zinc-500"
                      }`}
                    >
                      {status.enabled}
                    </span>
                  </span>
                </button>
                <label className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    disabled={save.isPending}
                    aria-label={`${provider.name}: ${t.enabled}`}
                    checked={config?.enabled ?? false}
                    onChange={(e) =>
                      save.mutate({ providerId: provider.id, body: { enabled: e.target.checked } })
                    }
                  />
                  {status.enabled}
                </label>
              </div>

              {isOpen && (
                <div className="space-y-3 border-t border-edge bg-surface/40 px-3 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {provider.inputs.map((input) => (
                      <input
                        key={input.key}
                        className="input w-full min-w-0 sm:w-60"
                        aria-label={providerInputLabel(input.key, input.label, t)}
                        disabled={save.isPending}
                        type={input.type === "password" ? "password" : "text"}
                        {...providerInputAttributes(provider.id, input)}
                        placeholder={
                          input.placeholder && !config?.setKeys.includes(input.key)
                            ? input.placeholder
                            : providerInputPlaceholder(
                                input.key,
                                input.label,
                                config?.setKeys.includes(input.key) ?? false,
                                t,
                              )
                        }
                        value={draft[input.key] ?? ""}
                        onChange={(e) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [provider.id]: { ...prev[provider.id], [input.key]: e.target.value },
                          }))
                        }
                      />
                    ))}
                    <button
                      type="button"
                      className="btn"
                      disabled={Object.keys(draft).length === 0 || save.isPending}
                      onClick={() => {
                        save.mutate({ providerId: provider.id, body: { inputValues: draft } });
                      }}
                    >
                      {t.save}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={test.isPending || save.isPending || Object.keys(draft).length > 0}
                      title={Object.keys(draft).length > 0 ? t.uiSaveBeforeTest : undefined}
                      onClick={() => test.mutate(provider.id)}
                    >
                      {t.test}
                    </button>
                  </div>
                  {showPoolLimits && (
                    <PoolLimits
                      def={provider}
                      config={config}
                      onSave={(body) => save.mutate({ providerId: provider.id, body })}
                    />
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {provider.models.map((model) => (
                      <span key={model.modelName} className="chip bg-zinc-800 text-zinc-400">
                        {modelKindLabel(model.kind, t)} ·{" "}
                        {modelDisplayName(model.modelName, model.name, t)}
                      </span>
                    ))}
                  </div>
                  {showComfyFiles && provider.id === "comfyui" && <ComfyFilesManager />}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Per-connection scheduler pool limits. Blank input clears the override → the
 * provider default applies. Saved on blur/Enter and effective on the next
 * dispatch (running jobs are never disturbed).
 */
function PoolLimits({
  def,
  config,
  onSave,
}: {
  def: ProviderDef;
  config: ProviderConfig | undefined;
  onSave: (body: { concurrency?: number | null; rateLimitPerMin?: number | null }) => void;
}) {
  const { t } = useI18n();
  const [conc, setConc] = useState(config?.concurrency != null ? String(config.concurrency) : "");
  const [rate, setRate] = useState(
    config?.rateLimitPerMin != null ? String(config.rateLimitPerMin) : "",
  );

  function commitConc() {
    const raw = conc.trim();
    if (raw === "") return onSave({ concurrency: null });
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= 1) onSave({ concurrency: n });
  }
  function commitRate() {
    const raw = rate.trim();
    if (raw === "") return onSave({ rateLimitPerMin: null });
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= 0) onSave({ rateLimitPerMin: n });
  }

  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-zinc-400">
      <label className="flex items-center gap-1.5 whitespace-nowrap">
        {t.concurrencyLimit}
        <input
          type="number"
          min={1}
          className="input h-7 w-12 py-0 text-xs"
          placeholder={String(def.defaultConcurrency)}
          value={conc}
          onChange={(e) => setConc(e.target.value)}
          onBlur={commitConc}
          onKeyDown={(e) => e.key === "Enter" && commitConc()}
        />
      </label>
      <label className="flex items-center gap-1.5 whitespace-nowrap">
        {t.rateLimitPerMin}
        <input
          type="number"
          min={0}
          className="input h-7 w-14 py-0 text-xs"
          placeholder={
            def.defaultRateLimitPerMin > 0 ? String(def.defaultRateLimitPerMin) : t.unlimited
          }
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          onBlur={commitRate}
          onKeyDown={(e) => e.key === "Enter" && commitRate()}
        />
      </label>
      <span className="whitespace-nowrap text-zinc-600">{t.poolLimitsHint}</span>
    </div>
  );
}

/** Small circle: spinner while the workflow adapts, then a ready/failed dot. */
function ComfyFileStatus({ status, errorReason }: { status: string; errorReason: string | null }) {
  const { t } = useI18n();
  if (status === "adapting") {
    return (
      <span
        title={t.adaptingWorkflow}
        className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-zinc-600 border-t-sky-400"
      />
    );
  }
  if (status === "failed") {
    return (
      <span
        title={errorReason ?? t.adaptationFailed}
        className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-red-500"
      />
    );
  }
  return (
    <span
      title={t.ready}
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500"
    />
  );
}

interface ComfyFileRow {
  id: string;
  name: string;
  kind: string;
  status: string;
  errorReason: string | null;
}

/**
 * ComfyUI workflow registry (global, not project-scoped). Importing the API
 * JSON you export from ComfyUI is the primary action — image vs. video is
 * detected during adaptation, so there's nothing to classify by hand. A paste
 * box stays available for copy-paste, but it's secondary.
 */
function ComfyFilesManager() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteName, setPasteName] = useState("");
  const [pasteJson, setPasteJson] = useState("");
  const [importError, setImportError] = useState<string | null>(null);

  const files = useQuery({
    queryKey: ["comfy-files"],
    queryFn: () => api<{ files: ComfyFileRow[] }>("/api/comfy-files"),
    // Poll only while a workflow is still being adapted, then stop.
    refetchInterval: (query) =>
      query.state.data?.files.some((f) => f.status === "adapting") ? 1500 : false,
  });

  // kind is a placeholder here — adaptation detects and overwrites it.
  const add = useMutation({
    mutationFn: (body: { name: string; json: string }) =>
      api("/api/comfy-files", { method: "POST", json: { kind: "image", ...body } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["comfy-files"] }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/comfy-files/${id}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["comfy-files"] }),
  });

  /** Register one workflow, validating JSON client-side so failures are visible. */
  async function register(name: string, json: string): Promise<boolean> {
    try {
      JSON.parse(json);
    } catch {
      setImportError(`${name}: ${t.importInvalidJson}`);
      return false;
    }
    try {
      await add.mutateAsync({ name, json });
      return true;
    } catch (err) {
      setImportError(`${name}: ${err instanceof Error ? err.message : t.importFailed}`);
      return false;
    }
  }

  async function importFiles(list: FileList | null) {
    if (!list) return;
    setImportError(null);
    for (const file of Array.from(list)) {
      await register(file.name.replace(/\.json$/i, ""), await file.text());
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const rows = files.data?.files ?? [];

  return (
    <div className="space-y-3 border-t border-edge pt-3">
      <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">{t.comfyFiles}</p>
      <p className="text-xs text-zinc-500">{t.comfyFilesHint}</p>

      {rows.length > 0 ? (
        <div className="space-y-1">
          {rows.map((file) => (
            <div
              key={file.id}
              className="rounded-md bg-surface/60 px-2 py-1.5 text-sm text-zinc-300"
            >
              <div className="flex items-center gap-2">
                <ComfyFileStatus status={file.status} errorReason={file.errorReason} />
                <span className="chip bg-zinc-800 text-zinc-400">{file.kind}</span>
                <span className="flex-1 truncate">{file.name}</span>
                <button
                  type="button"
                  className="text-xs text-zinc-500 hover:text-red-400"
                  onClick={() => remove.mutate(file.id)}
                >
                  {t.delete}
                </button>
              </div>
              {file.status === "failed" && file.errorReason && (
                <p className="mt-1 pl-5 text-xs text-red-400">{file.errorReason}</p>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-zinc-600">{t.comfyFilesEmpty}</p>
      )}

      {importError && (
        <p className="rounded-md bg-red-950/50 px-2 py-1.5 text-xs text-red-400">{importError}</p>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="application/json,.json"
        multiple
        className="hidden"
        onChange={(e) => importFiles(e.target.files)}
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn"
          disabled={add.isPending}
          onClick={() => fileInputRef.current?.click()}
        >
          {t.importApiFile}
        </button>
        <button type="button" className="btn-ghost text-xs" onClick={() => setPasteOpen((v) => !v)}>
          {t.orPasteJson}
        </button>
      </div>

      {pasteOpen && (
        <div className="space-y-2 rounded-md border border-edge bg-surface/40 p-2">
          <input
            className="input w-full"
            placeholder={t.workflowName}
            value={pasteName}
            onChange={(e) => setPasteName(e.target.value)}
          />
          <textarea
            className="input min-h-28 w-full resize-y font-mono text-xs"
            placeholder={t.workflowJson}
            value={pasteJson}
            onChange={(e) => setPasteJson(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={!pasteName || !pasteJson || add.isPending}
            onClick={async () => {
              setImportError(null);
              if (await register(pasteName, pasteJson)) {
                setPasteName("");
                setPasteJson("");
                setPasteOpen(false);
              }
            }}
          >
            {t.addComfyFile}
          </button>
        </div>
      )}
    </div>
  );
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
  });

  const kinds = [
    { kind: "text" as const, label: t.slot_text },
    { kind: "image" as const, label: t.slot_image },
    { kind: "video" as const, label: t.slot_video },
    { kind: "tts" as const, label: t.slot_tts },
  ];

  return (
    <div className="space-y-3">
      <h2 className="text-base font-semibold text-white">{t.modelServices}</h2>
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
      <div className="rounded-md border border-edge bg-surface/40 p-3 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="text-zinc-400">{t.compositorStatus}</span>
          <span className={ffmpeg.data?.available ? "text-emerald-400" : "text-amber-400"}>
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
  });

  const clear = useMutation({
    mutationFn: (category: string) =>
      api("/api/settings/storage/clear", { method: "POST", json: { category } }),
    onSuccess: () => {
      setConfirm(null);
      queryClient.invalidateQueries({ queryKey: ["storage"] });
      queryClient.invalidateQueries({ queryKey: ["assets"] });
    },
  });

  const catLabel = (c: string) => (t as Record<string, string>)[`cat_${c}`] ?? c;
  const rootValue = root ?? data.data?.root ?? "";

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-white">{t.storage}</h2>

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

      <div className="divide-y divide-edge rounded-md border border-edge">
        {(data.data?.categories ?? []).map((c) => (
          <div key={c.category} className="flex items-center gap-3 px-3 py-2 text-sm">
            <span className="w-32 shrink-0 font-medium text-zinc-200">{catLabel(c.category)}</span>
            <span className="flex-1 text-xs text-zinc-500">
              {c.files} {t.files} · {formatBytes(c.bytes)}
            </span>
            <button
              type="button"
              className="btn-ghost text-xs text-red-400 disabled:opacity-40"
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
        <h3 className="text-sm font-semibold text-white">{title}</h3>
        <p className="text-xs text-zinc-400">{body}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost text-xs" onClick={onCancel}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn bg-red-700 text-xs hover:bg-red-600"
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
