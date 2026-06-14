"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
  calculateVideoDimensions,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Bot, FolderCog, Plug, Server, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ModelPicker } from "./ModelPicker";
import { UsageSection } from "./UsageSection";
import { pickerValueToStoredTextModel, storedTextModelToPickerValue } from "./modelPickerState";
import { providerInputAttributes } from "./providerInputState";

type Section = "project" | "connections" | "services" | "agent" | "usage";

/**
 * Unified settings entry point, shown as a popup with internal left-side
 * section navigation. Project-bound comic-drama settings live under
 * "Project"; everything else (connections, services, agent orchestration)
 * is global.
 */
export function SettingsModal({
  projectId,
  open,
  onClose,
}: {
  projectId: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [section, setSection] = useState<Section>("project");
  if (!open) return null;

  const sections: { id: Section; label: string; icon: typeof FolderCog }[] = [
    { id: "project", label: t.projectSettings, icon: FolderCog },
    { id: "connections", label: t.modelConnections, icon: Plug },
    { id: "services", label: t.modelServices, icon: Server },
    { id: "agent", label: t.agentSettings, icon: Bot },
    { id: "usage", label: t.usage, icon: BarChart3 },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/60"
        onClick={onClose}
        aria-label={t.close}
      />
      <dialog
        open
        className="panel relative z-10 flex h-[80vh] w-[860px] max-w-[95vw] overflow-hidden"
        aria-label={t.settings}
      >
        <nav className="w-44 shrink-0 space-y-1 border-r border-edge bg-surface/50 p-3">
          <div className="mb-2 flex items-center justify-between px-2">
            <span className="text-sm font-semibold text-white">{t.settings}</span>
          </div>
          {sections.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${
                section === id ? "bg-accent/20 text-white" : "text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setSection(id)}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </nav>
        <div className="relative flex-1 overflow-y-auto p-5">
          <button
            type="button"
            className="absolute right-4 top-4 text-zinc-500 hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} />
          </button>
          {section === "project" && <ProjectSection projectId={projectId} />}
          {section === "connections" && <ConnectionsSection />}
          {section === "services" && <ServicesSection />}
          {section === "agent" && <AgentSection />}
          {section === "usage" && <UsageSection projectId={projectId} />}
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
  genre: string;
  artStyle: string;
  episodeCount: number;
  episodeDurationSec: number;
  videoRatio: string;
  imageQuality: string;
  defaultTextModel: string | null;
  defaultImageModel: string | null;
  defaultVideoModel: string | null;
  defaultTtsModel: string | null;
}

function ProjectSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Partial<Project>>({});

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: Project }>(`/api/projects/${projectId}`),
  });
  useEffect(() => {
    if (project.data) setForm(project.data.project);
  }, [project.data]);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}`, {
        method: "PATCH",
        json: {
          name: form.name,
          intro: form.intro,
          defaultTextModel: form.defaultTextModel,
          defaultImageModel: form.defaultImageModel,
          defaultVideoModel: form.defaultVideoModel,
          defaultTtsModel: form.defaultTtsModel,
        },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["project", projectId] }),
  });

  function set<K extends keyof Project>(key: K, value: Project[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  const modelSlots = [
    { key: "defaultTextModel" as const, kind: "text" as const, label: t.slot_text },
    { key: "defaultImageModel" as const, kind: "image" as const, label: t.slot_image },
    { key: "defaultVideoModel" as const, kind: "video" as const, label: t.slot_video },
    { key: "defaultTtsModel" as const, kind: "tts" as const, label: t.slot_tts },
  ];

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
        <Field label={t.genre}>
          <select className="input disabled:opacity-60" disabled value={form.genre ?? ""}>
            {PROJECT_GENRE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`genre_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t.artStyle}>
          <select className="input disabled:opacity-60" disabled value={form.artStyle ?? ""}>
            {PROJECT_ART_STYLE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`artStyle_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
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
              value={form.videoRatio ?? "9:16"}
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
      </div>
      <p className="text-xs text-zinc-500">
        {t.lockedAfterCreate} {t.outputSize}: {formatDimensions(form.videoRatio, form.imageQuality)}
      </p>

      <h3 className="pt-2 text-sm font-medium text-zinc-300">{t.modelServices}</h3>
      <div className="space-y-2">
        {modelSlots.map(({ key, kind, label }) => (
          <div key={key} className="flex items-center gap-3">
            <span className="w-28 shrink-0 text-xs text-zinc-400">{label}</span>
            <div className="flex-1">
              <ModelPicker
                kind={kind}
                value={
                  key === "defaultTextModel"
                    ? storedTextModelToPickerValue(form[key])
                    : form[key]
                      ? { providerId: "", modelName: form[key] ?? "" }
                      : null
                }
                onChange={(next) =>
                  set(
                    key,
                    (key === "defaultTextModel"
                      ? pickerValueToStoredTextModel(next)
                      : next.modelName) as Project[typeof key],
                  )
                }
              />
            </div>
          </div>
        ))}
      </div>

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
}
interface ProviderConfig {
  providerId: string;
  enabled: boolean;
  setKeys: string[];
  lastTestOk: boolean | null;
}

function ConnectionsSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [testResult, setTestResult] = useState<Record<string, string>>({});

  const data = useQuery({
    queryKey: ["providers"],
    queryFn: () => api<{ providers: ProviderDef[]; configs: ProviderConfig[] }>("/api/providers"),
  });

  const save = useMutation({
    mutationFn: ({ providerId, body }: { providerId: string; body: unknown }) =>
      api(`/api/providers/${providerId}`, { method: "PUT", json: body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["providers"] }),
  });

  const test = useMutation({
    mutationFn: (providerId: string) =>
      api<{ status: { state: string; detail: string } }>(`/api/providers/${providerId}/test`, {
        method: "POST",
      }),
    onSuccess: (result, providerId) => {
      setTestResult((prev) => ({ ...prev, [providerId]: result.status.state }));
      queryClient.invalidateQueries({ queryKey: ["providers"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const configFor = (id: string) => data.data?.configs.find((c) => c.providerId === id);

  return (
    <div className="space-y-3">
      <h2 className="text-base font-semibold text-white">{t.modelConnections}</h2>
      <div className="divide-y divide-edge rounded-md border border-edge">
        {data.data?.providers.map((provider) => {
          const config = configFor(provider.id);
          const draft = drafts[provider.id] ?? {};
          const isOpen = expanded === provider.id;
          const state = testResult[provider.id];
          return (
            <div key={provider.id}>
              {/* Compact row: name + small description on the same line */}
              <div className="flex w-full items-center gap-3 px-3 py-2 hover:bg-surface/60">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  onClick={() => setExpanded(isOpen ? null : provider.id)}
                >
                  <span className="text-sm font-medium text-white">{provider.name}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
                    {provider.description}
                  </span>
                  {state && (
                    <span
                      className={`chip ${state === "connected" ? "bg-emerald-900 text-emerald-300" : state === "disconnected" ? "bg-red-900 text-red-300" : "bg-zinc-800 text-zinc-400"}`}
                    >
                      {state === "connected"
                        ? t.connected
                        : state === "disconnected"
                          ? t.disconnected
                          : "?"}
                    </span>
                  )}
                </button>
                <label className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={config?.enabled ?? false}
                    onChange={(e) =>
                      save.mutate({ providerId: provider.id, body: { enabled: e.target.checked } })
                    }
                  />
                  {t.enabled}
                </label>
              </div>

              {isOpen && (
                <div className="space-y-3 border-t border-edge bg-surface/40 px-3 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {provider.inputs.map((input) => (
                      <input
                        key={input.key}
                        className="input w-60"
                        type={input.type === "password" ? "password" : "text"}
                        {...providerInputAttributes(provider.id, input)}
                        placeholder={
                          config?.setKeys.includes(input.key)
                            ? `${input.label} (set)`
                            : input.placeholder || input.label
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
                        setDrafts((prev) => ({ ...prev, [provider.id]: {} }));
                      }}
                    >
                      {t.save}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={test.isPending}
                      onClick={() => test.mutate(provider.id)}
                    >
                      {t.test}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {provider.models.map((model) => (
                      <span key={model.modelName} className="chip bg-zinc-800 text-zinc-400">
                        {model.kind} · {model.name}
                      </span>
                    ))}
                  </div>
                  {provider.id === "comfyui" && <ComfyFilesManager />}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Small circle: spinner while the workflow adapts, then a ready/failed dot. */
function ComfyFileStatus({ status, errorReason }: { status: string; errorReason: string | null }) {
  if (status === "adapting") {
    return (
      <span
        title="Adapting workflow…"
        className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-zinc-600 border-t-sky-400"
      />
    );
  }
  if (status === "failed") {
    return (
      <span
        title={errorReason ?? "Adaptation failed"}
        className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-red-500"
      />
    );
  }
  return (
    <span title="Ready" className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500" />
  );
}

function ComfyFilesManager() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"image" | "video">("image");
  const [json, setJson] = useState("");

  const files = useQuery({
    queryKey: ["comfy-files"],
    queryFn: () =>
      api<{
        files: {
          id: string;
          name: string;
          kind: string;
          status: string;
          errorReason: string | null;
        }[];
      }>("/api/comfy-files"),
    // Poll only while a workflow is still being adapted, then stop.
    refetchInterval: (query) =>
      query.state.data?.files.some((f) => f.status === "adapting") ? 1500 : false,
  });

  const add = useMutation({
    mutationFn: () => api("/api/comfy-files", { method: "POST", json: { name, kind, json } }),
    onSuccess: () => {
      setName("");
      setJson("");
      queryClient.invalidateQueries({ queryKey: ["comfy-files"] });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/comfy-files/${id}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["comfy-files"] }),
  });

  return (
    <div className="space-y-2 border-t border-edge pt-3">
      <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">{t.comfyFiles}</p>
      {files.data?.files.map((file) => (
        <div key={file.id} className="flex items-center gap-2 text-sm text-zinc-300">
          <ComfyFileStatus status={file.status} errorReason={file.errorReason} />
          <span className="chip bg-zinc-800 text-zinc-400">{file.kind}</span>
          <span className="flex-1">{file.name}</span>
          <button
            type="button"
            className="text-xs text-zinc-500 hover:text-red-400"
            onClick={() => remove.mutate(file.id)}
          >
            {t.delete}
          </button>
        </div>
      ))}
      <div className="flex gap-2">
        <input
          className="input w-40"
          placeholder={t.projectName}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <select
          className="input w-24"
          value={kind}
          onChange={(e) => setKind(e.target.value as never)}
        >
          <option value="image">image</option>
          <option value="video">video</option>
        </select>
        <input
          className="input flex-1"
          placeholder={t.workflowJson}
          value={json}
          onChange={(e) => setJson(e.target.value)}
        />
        <button
          type="button"
          className="btn"
          disabled={!name || !json || add.isPending}
          onClick={() => add.mutate()}
        >
          {t.addComfyFile}
        </button>
      </div>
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

function ServicesSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const bindings = useQuery({
    queryKey: ["bindings"],
    queryFn: () => api<{ bindings: Binding[] }>("/api/settings/bindings"),
  });
  const save = useMutation({
    mutationFn: (body: Binding) => api("/api/settings/bindings", { method: "PUT", json: body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["bindings"] }),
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
      </div>
    </div>
  );
}

/* ── Agent orchestration (global) ─────────────────────────────────────── */

interface AgentSettings {
  defaultTextModel: string | null;
  subagentModel: string | null;
  compressionThreshold: number;
  keepRecent: number;
  idleAfterMs: number;
  maxToolRounds: number;
}

function AgentSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Partial<AgentSettings>>({});

  const settings = useQuery({
    queryKey: ["agent-settings"],
    queryFn: () => api<{ settings: AgentSettings }>("/api/settings/agent"),
  });
  useEffect(() => {
    if (settings.data) setForm(settings.data.settings);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () => api("/api/settings/agent", { method: "PUT", json: form }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["agent-settings"] }),
  });

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-white">{t.agentSettings}</h2>
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <span className="w-44 shrink-0 text-xs text-zinc-400">{t.defaultTextModel}</span>
          <div className="flex-1">
            <ModelPicker
              kind="text"
              value={storedTextModelToPickerValue(form.defaultTextModel)}
              onChange={(next) =>
                setForm((prev) => ({
                  ...prev,
                  defaultTextModel: pickerValueToStoredTextModel(next),
                }))
              }
            />
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="w-44 shrink-0 text-xs text-zinc-400">{t.subagentModel}</span>
          <div className="flex-1">
            <ModelPicker
              kind="text"
              value={storedTextModelToPickerValue(form.subagentModel)}
              onChange={(next) =>
                setForm((prev) => ({
                  ...prev,
                  subagentModel: pickerValueToStoredTextModel(next),
                }))
              }
            />
          </div>
        </div>
        {(
          [
            ["compressionThreshold", t.compressionThreshold],
            ["keepRecent", t.keepRecent],
            ["idleAfterMs", t.idleDelay],
            ["maxToolRounds", t.maxToolRounds],
          ] as const
        ).map(([key, label]) => (
          <div key={key} className="flex items-center gap-3">
            <span className="w-44 shrink-0 text-xs text-zinc-400">{label}</span>
            <input
              className="input w-40"
              type="number"
              min={1}
              value={form[key] ?? 0}
              onChange={(e) => setForm((prev) => ({ ...prev, [key]: Number(e.target.value) }))}
            />
          </div>
        ))}
      </div>
      <button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>
        {t.save}
      </button>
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
