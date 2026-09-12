"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { modelDisplayName } from "./modelDisplay";
import {
  buildModelOptions,
  modelSelectionForProviderChange,
  resolveSelectedProviderId,
} from "./modelPickerState";

interface ProviderDef {
  id: string;
  name: string;
  models: { kind: string; name: string; modelName: string }[];
}
interface ProviderConfig {
  providerId: string;
  enabled: boolean;
}
interface ProviderModel {
  kind: string;
  name: string;
  modelName: string;
  source?: "remote" | "static";
  /** Whether this model/mode supports native audio output (H3/Seedance). */
  hasNativeAudio?: boolean;
}
interface ComfyFile {
  id: string;
  name: string;
  kind: string;
  status?: string;
}

/** H3 本地模式选项 (FL2VA / Ref2VA) */
const H3_MODES = [
  { value: "h3_fl2va", labelKey: "h3ModeFl2va" as const, hasNativeAudio: true },
  { value: "h3_ref2va", labelKey: "h3ModeRef2va" as const, hasNativeAudio: true },
] as const;

/** Seedance 2.5 模式选项 */
const SEEDANCE_MODES = [
  { value: "seedance_text", labelKey: "seedanceModeText" as const, hasNativeAudio: true },
  { value: "seedance_reference", labelKey: "seedanceModeReference" as const, hasNativeAudio: true },
  { value: "seedance_edit", labelKey: "seedanceModeEdit" as const, hasNativeAudio: true },
  { value: "seedance_extend", labelKey: "seedanceModeExtend" as const, hasNativeAudio: true },
] as const;

/** All native audio+video modes combined, keyed by value. */
const NATIVE_AV_MODES = [...H3_MODES, ...SEEDANCE_MODES].reduce(
  (acc, mode) => {
    acc[mode.value] = mode;
    return acc;
  },
  {} as Record<string, { value: string; labelKey: string; hasNativeAudio: boolean }>,
);

export type ModelPickerKind = "text" | "image" | "video" | "tts" | "native_av";

/**
 * Two-level model selector: the first level lists enabled providers that
 * serve the requested kind; the second level lists that provider's models.
 * For ComfyUI the second level lists the registered workflow API files of
 * the matching kind (value: "comfyui-<kind>:<fileId>").
 *
 * When kind === "native_av", the second level shows H3 FL2VA/Ref2VA or
 * Seedance 2.5 mode options instead of raw model names. A visual indicator
 * (Volume2 icon) marks modes that produce native audio+video output.
 */
export function ModelPicker({
  kind,
  value,
  onChange,
  compact = false,
}: {
  kind: ModelPickerKind;
  value: { providerId: string; modelName: string } | null;
  onChange: (next: { providerId: string; modelName: string }) => void;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const [draftProviderId, setDraftProviderId] = useState<string | null>(null);
  const [manualRefresh, setManualRefresh] = useState<{
    providerId: string;
    kind: string;
    nonce: number;
  } | null>(null);
  const [mismatchRefreshKey, setMismatchRefreshKey] = useState<string | null>(null);
  const providers = useQuery({
    queryKey: ["providers"],
    queryFn: () => api<{ providers: ProviderDef[]; configs: ProviderConfig[] }>("/api/providers"),
  });
  const comfy = useQuery({
    queryKey: ["comfy-files"],
    queryFn: () => api<{ files: ComfyFile[] }>("/api/comfy-files"),
    enabled: kind === "image" || kind === "video" || kind === "native_av",
  });

  const enabledIds = new Set(
    (providers.data?.configs ?? []).filter((c) => c.enabled).map((c) => c.providerId),
  );
  const level1 = (providers.data?.providers ?? []).filter(
    (p) => enabledIds.has(p.id) && p.models.some((m) => m.kind === kind),
  );
  const staleProvider =
    value?.providerId && !level1.some((provider) => provider.id === value.providerId)
      ? ((providers.data?.providers ?? []).find((provider) => provider.id === value.providerId) ??
        null)
      : null;
  const pickerIdentity = `${kind}:${value?.providerId ?? ""}:${value?.modelName ?? ""}`;

  useEffect(() => {
    if (pickerIdentity) setDraftProviderId(null);
  }, [pickerIdentity]);

  const selectedProviderId = resolveSelectedProviderId({
    providers: level1,
    kind,
    value,
    draftProviderId,
  });
  const selectedProvider = level1.find((p) => p.id === selectedProviderId) ?? staleProvider;
  const selectedModelKey =
    value?.providerId === selectedProviderId && value.modelName
      ? `${selectedProviderId}:${kind}:${value.modelName}`
      : "";
  const manualRefreshApplies =
    manualRefresh?.providerId === selectedProviderId && manualRefresh.kind === kind;
  const forceRefresh =
    manualRefreshApplies || (!!selectedModelKey && mismatchRefreshKey === selectedModelKey);

  const remoteModels = useQuery({
    queryKey: [
      "provider-models",
      selectedProviderId,
      kind,
      manualRefreshApplies ? manualRefresh.nonce : 0,
      mismatchRefreshKey === selectedModelKey ? mismatchRefreshKey : "",
    ],
    queryFn: () =>
      api<{ models: ProviderModel[] }>(
        `/api/providers/${selectedProviderId}/models?kind=${kind}${forceRefresh ? "&refresh=1" : ""}`,
      ),
    enabled: !!selectedProviderId && !staleProvider && selectedProviderId !== "comfyui",
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => {
    if (!selectedModelKey || !remoteModels.data?.models) return;
    const hasSelectedModel = remoteModels.data.models.some(
      (model) => model.modelName === value?.modelName,
    );
    if (!hasSelectedModel && mismatchRefreshKey !== selectedModelKey) {
      setMismatchRefreshKey(selectedModelKey);
    }
  }, [mismatchRefreshKey, remoteModels.data?.models, selectedModelKey, value?.modelName]);

  const level2: { label: string; value: string; hasNativeAudio?: boolean }[] = useMemo(() => {
    // For native audio+video kind, show mode options instead of raw model names.
    if (kind === "native_av") {
      const providerId = selectedProvider?.id ?? "";
      const isH3 =
        providerId.includes("hailuo") ||
        providerId.includes("minimax") ||
        providerId.includes("comfy");
      const isSeedance =
        providerId.includes("seedance") ||
        providerId.includes("volcengine") ||
        providerId.includes("ark");
      const modes = isSeedance ? SEEDANCE_MODES : isH3 ? H3_MODES : [];
      return modes.map((mode) => ({
        label: t[mode.labelKey],
        value: mode.value,
        hasNativeAudio: mode.hasNativeAudio,
      }));
    }
    return buildModelOptions({
      kind,
      selectedProvider,
      remoteModels: remoteModels.data?.models,
      // Only workflows that finished adapting are usable as a selection.
      comfyFiles: (comfy.data?.files ?? []).filter((f) => !f.status || f.status === "ready"),
      value,
    }).map((option) => ({ ...option, label: modelDisplayName(option.value, option.label, t) }));
  }, [comfy.data?.files, kind, remoteModels.data?.models, selectedProvider, t, value]);
  const selectedModelValue =
    value?.providerId === selectedProviderId &&
    value?.modelName &&
    level2.some((m) => m.value === value.modelName)
      ? value.modelName
      : (level2[0]?.value ?? "");

  const providerClassName = compact
    ? "input h-9 !w-24 shrink-0 rounded-md px-2 !py-0 text-[10px] leading-none text-zinc-400"
    : "input !w-36 shrink-0";
  const modelClassName = compact
    ? "input h-9 min-w-0 flex-1 rounded-md px-2 !py-0 text-[10px] leading-none text-zinc-400"
    : "input min-w-0 flex-1";
  const refreshClassName = compact
    ? "btn-ghost h-9 w-9 justify-center px-0 text-zinc-500"
    : "btn-ghost h-10 w-10 justify-center px-0";
  const iconSize = compact ? 12 : 16;

  return (
    <div className={compact ? "flex min-w-0 items-center gap-1" : "flex w-full gap-2"}>
      <select
        className={providerClassName}
        value={selectedProviderId}
        onChange={(e) => {
          const providerId = e.target.value;
          setDraftProviderId(providerId);
          const next = modelSelectionForProviderChange({
            providerId,
            providers: level1,
            kind,
          });
          if (next) onChange(next);
        }}
      >
        {level1.length === 0 && !staleProvider && <option value="">—</option>}
        {staleProvider && (
          <option value={staleProvider.id}>
            {staleProvider.name} ({staleProvider.id})
          </option>
        )}
        {level1.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <select
        className={modelClassName}
        value={selectedModelValue}
        onChange={(e) =>
          selectedProvider &&
          onChange({ providerId: selectedProvider.id, modelName: e.target.value })
        }
      >
        {level2.length === 0 && <option value="">—</option>}
        {level2.map((m) => (
          <option key={m.value} value={m.value}>
            {(m as { hasNativeAudio?: boolean }).hasNativeAudio ? "♫ " : ""}
            {m.label}
          </option>
        ))}
      </select>
      {selectedProvider?.id !== "comfyui" && (
        <button
          type="button"
          className={refreshClassName}
          title={t.refreshModels}
          disabled={!selectedProvider || remoteModels.isFetching}
          onClick={() =>
            selectedProvider &&
            setManualRefresh((current) => ({
              providerId: selectedProvider.id,
              kind,
              nonce: manualRefreshApplies ? (current?.nonce ?? 0) + 1 : 1,
            }))
          }
        >
          <RefreshCw size={iconSize} className={remoteModels.isFetching ? "animate-spin" : ""} />
        </button>
      )}
    </div>
  );
}
