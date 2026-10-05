"use client";

/**
 * 两级模型选择器：第一级选 provider，第二级选该 provider 在这个类别下的模型或模式。
 *
 * 数据通道：`/api/providers`（定义与启用状态）、`/api/providers/<id>/models`（远端清单）、
 * `/api/comfy-files`（已注册的 ComfyUI 工作流）→ 本组件；选择结果通过 `onChange` 交回调用方，
 * 本组件不保存、不提交。
 * 边界：不写默认模型、不改连接配置，只产出一个 `{ providerId, modelName }`；哪些 provider 可选
 * 由服务端启用的配置行决定，选择器不猜。
 * 不变量：第一级只列「已启用、且声明了当前类别」的 provider；存的值属于一个当前不可选的 provider
 *   时，把它当 stale 单列出来，不静默改成别的 provider。模型引用最终怎么解析由服务端那条链决定，
 *   这里是引用而非权威（见 docs/fixlog/20260622-模型解析折叠为单一全局默认.md）。
 * 渲染状态：无骨架屏；`providers` 未就绪或第一级为空时给一个 `—` 占位项，第二级为空同样给占位，
 *   因此不会出现「下拉里什么都没有」的空白控件。
 * 响应式：`compact` 变体用于对话输入条，缩小宽度与字号（`text-10`）；其余响应式差异只在宽度
 *   utility 上，无断点分支、无动画（除刷新按钮的 `animate-spin`）。
 */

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

/** `/api/providers` 返回的一条定义。 */
interface ProviderDef {
  id: string;
  name: string;
  models: { kind: string; name: string; modelName: string }[];
}
/** 一行 provider 配置；只有 `enabled` 参与第一级的过滤。 */
interface ProviderConfig {
  providerId: string;
  enabled: boolean;
}
/** 远端模型清单里的一项。 */
interface ProviderModel {
  kind: string;
  name: string;
  modelName: string;
  /** 来自远端拉取还是定义里静态声明。 */
  source?: "remote" | "static";
  /** 该模型 / 模式是否支持原生音频输出（H3 与 Seedance）。 */
  hasNativeAudio?: boolean;
}
/** 已注册的 ComfyUI 工作流文件。 */
interface ComfyFile {
  id: string;
  name: string;
  kind: string;
  /** 适配状态；只有 `ready`（或缺省）的工作流能作为选择项。 */
  status?: string;
}

/** H3 的两个模式选项；两个都标了原生音视频输出（`hasNativeAudio`）。 */
const H3_MODES = [
  { value: "h3_fl2va", labelKey: "h3ModeFl2va" as const, hasNativeAudio: true },
  { value: "h3_ref2va", labelKey: "h3ModeRef2va" as const, hasNativeAudio: true },
] as const;

/** Seedance 2.5 的四个模式选项；四个都标了原生音视频输出。 */
const SEEDANCE_MODES = [
  { value: "seedance_text", labelKey: "seedanceModeText" as const, hasNativeAudio: true },
  { value: "seedance_reference", labelKey: "seedanceModeReference" as const, hasNativeAudio: true },
  { value: "seedance_edit", labelKey: "seedanceModeEdit" as const, hasNativeAudio: true },
  { value: "seedance_extend", labelKey: "seedanceModeExtend" as const, hasNativeAudio: true },
] as const;

/** 全部原生音视频模式，按 value 建索引；当前只用于集中登记这些模式，第二级直接用各自的 `hasNativeAudio`。 */
const NATIVE_AV_MODES = [...H3_MODES, ...SEEDANCE_MODES].reduce(
  (acc, mode) => {
    acc[mode.value] = mode;
    return acc;
  },
  {} as Record<string, { value: string; labelKey: string; hasNativeAudio: boolean }>,
);

/** 选择器支持的模型类别；比 `ConnectionKind` 多一个 `native_av`（原生音视频模式）。 */
export type ModelPickerKind = "text" | "image" | "video" | "tts" | "native_av";

/**
 * 两级模型选择器：第一级列出「已启用、且服务当前类别」的 provider，第二级列这个 provider 的模型。
 * ComfyUI 的第二级是已注册且适配完成的工作流文件（value 编成 `comfyui-<kind>:<fileId>`）。
 *
 * `kind` 为 `native_av` 时，第二级列的是 H3 的 FL2VA / Ref2VA 或 Seedance 2.5 的模式，而不是
 * 原始模型名；能产出原生音视频的模式在下拉里加「♫ 」前缀标记。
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
  // 手动刷新：记录是哪条 provider 的哪个类别加了多少次，作为 query key 的一部分；换 provider
  // 或换类别时旧记录自然失效。
  const [manualRefresh, setManualRefresh] = useState<{
    providerId: string;
    kind: string;
    nonce: number;
  } | null>(null);
  // 已选模型不在远端清单里时记下 key，触发一次带 refresh 的补齐拉取；同一个 key 只补一次，
  // 避免拉完还没有时反复请求。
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
  // 值指向的 provider 现在不在第一级里（被停用、或已不声明该类别）：单独列出来，界面上不至于
  // 静默切到别的 provider。它不参与远端清单请求。
  const staleProvider =
    value?.providerId && !level1.some((provider) => provider.id === value.providerId)
      ? ((providers.data?.providers ?? []).find((provider) => provider.id === value.providerId) ??
        null)
      : null;
  const pickerIdentity = `${kind}:${value?.providerId ?? ""}:${value?.modelName ?? ""}`;

  // 外部值真的变了（换类别、换 provider、换模型）才丢掉草稿选择，否则用户刚点的 provider
  // 会被一次无关的重渲染顶掉。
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

  // 远端清单刻意不过期：staleTime/gcTime 都设成无限、关掉挂载与重连时的重新拉取，只有用户点
  // 刷新按钮或下面那段「补齐」逻辑才会再打上游。上游拉取慢且可能限流，这里换取的是选择器的稳定。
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
    // ComfyUI 走工作流文件，不问远端模型清单；stale 的 provider 也不问。
    enabled: !!selectedProviderId && !staleProvider && selectedProviderId !== "comfyui",
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // 当前值不在拉回的清单里（模型刚发布、上次拉取失败）：带着 refresh 再补一次；同一个 key 只补
  // 一次，补完仍然没有就保持现状，不改用户的选择。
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
    // native_av 用的是「模式」而不是模型名：按 providerId 片段认模式家族，认不出来就没有候选。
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
      // 只有适配完成的工作流能作为选择项；`status` 缺省视为可用。
      comfyFiles: (comfy.data?.files ?? []).filter((f) => !f.status || f.status === "ready"),
      value,
    }).map((option) => ({ ...option, label: modelDisplayName(option.value, option.label, t) }));
  }, [comfy.data?.files, kind, remoteModels.data?.models, selectedProvider, t, value]);
  // 值不属于当前 provider、或已不在候选里时退回候选项第一项；第一项也没有就空字符串，
  // 由上面的占位 option 兜住。
  const selectedModelValue =
    value?.providerId === selectedProviderId &&
    value?.modelName &&
    level2.some((m) => m.value === value.modelName)
      ? value.modelName
      : (level2[0]?.value ?? "");

  const providerClassName = compact
    ? "input h-9 !w-24 shrink-0 px-2 !py-0 text-10 leading-none text-fg-muted"
    : "input !w-36 shrink-0";
  const modelClassName = compact
    ? "input h-9 min-w-0 flex-1 px-2 !py-0 text-10 leading-none text-fg-muted"
    : "input min-w-0 flex-1";
  const refreshClassName = compact
    ? "btn-ghost h-9 w-9 justify-center px-0 text-fg-subtle"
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
        {/* 第一级没有可选 provider、也没有 stale 项时给一个占位项，避免空下拉控件。 */}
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
            {/* 原生音视频模式加前缀标记；没有图标可用，就用这个字符。 */}
            {(m as { hasNativeAudio?: boolean }).hasNativeAudio ? "♫ " : ""}
            {m.label}
          </option>
        ))}
      </select>
      {/* ComfyUI 的候选来自工作流文件，没有远端清单可刷，所以不给刷新按钮。 */}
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
