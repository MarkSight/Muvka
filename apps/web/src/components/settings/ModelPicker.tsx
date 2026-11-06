"use client";

/**
 * 两级模型选择器：第一级选 provider，第二级选该 provider 在这个类别下的模型或模式。
 *
 * 数据通道按 `scope` 分两条：
 * - `system`（默认）：`/api/providers`（定义与系统层启用状态）、`/api/providers/<id>/models`
 *   （远端清单）。给设置页的全局默认绑定用——全局绑定只能指向系统层内置连接（见
 *   `defaultModels.repairInvalidDefaultModelBindings`），所以这里刻意不看个人连接。
 * - `owner`：`/api/me/catalog?kind=`（当前用户生效层的可选模型，个人行压系统行、发现失败由
 *   服务端回退静态声明）+ `/api/me/providers`（仅用于给 stale 值显示名字）。给智能体面板、
 *   画布这些「按运行人解析连接」的选择场景用，与服务端解析链
 *   （`enabledProviderConfigsForOwner` + `visibleProviderDefinitions`）同一口径。
 * 另有 `/api/comfy-files`（已注册的 ComfyUI 工作流）→ 本组件；选择结果通过 `onChange` 交回调用方，
 * 本组件不保存、不提交。
 * 边界：不写默认模型、不改连接配置，只产出一个 `{ providerId, modelName }`；哪些 provider 可选
 * 由服务端那条链决定，选择器不猜。
 * 不变量：第一级只列「当前 scope 下可用、且声明了当前类别」的 provider；存的值属于一个当前不可选的
 *   provider 时，把它当 stale 单列出来，不静默改成别的 provider。模型引用最终怎么解析由服务端那条链
 *   决定，这里是引用而非权威（见 docs/fixlog/20260622-模型解析折叠为单一全局默认.md）。
 * 渲染状态：无骨架屏；`providers` 未就绪或第一级为空时给一个 `—` 占位项，第二级为空同样给占位，
 *   因此不会出现「下拉里什么都没有」的空白控件。
 * 响应式：`compact` 变体用于对话输入条，缩小宽度与字号（`text-10`）；其余响应式差异只在宽度
 *   utility 上，无断点分支、无动画（除刷新按钮的 `animate-spin`）。
 */

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { modelDisplayName } from "./modelDisplay";
import {
  type PickerCatalogRow,
  buildModelOptions,
  catalogRowsToProviders,
  comfyFamilyPickerValue,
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
  /** 生成模型族标注（`/api/comfy-files` 行级字段，见 `comfyWorkflowFamilies.ts`）。 */
  generationFamily?: string | null;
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
export type ModelPickerKind = "text" | "image" | "video" | "tts" | "transcription" | "native_av";

/**
 * 选择器的数据范围：`owner` 按当前用户生效层（个人连接优先、系统连接兜底），`system` 只看系统层。
 * 与服务端解析链的对应关系见文件头。
 */
export type ModelPickerScope = "owner" | "system";

/**
 * 两级模型选择器：第一级列出「当前 scope 下可用、且服务当前类别」的 provider，第二级列这个
 * provider 的模型。ComfyUI 的第二级是已注册且适配完成的工作流文件（value 编成 `comfyui-<kind>:<fileId>`）。
 *
 * `kind` 为 `native_av` 时，第二级列的是 H3 的 FL2VA / Ref2VA 或 Seedance 2.5 的模式，而不是
 * 原始模型名；能产出原生音视频的模式在下拉里加「♫ 」前缀标记。
 */
export function ModelPicker({
  kind,
  value,
  onChange,
  compact = false,
  scope = "system",
  comfyImageFamily = false,
  selectFirstWhenEmpty = false,
  ariaLabel,
}: {
  kind: ModelPickerKind;
  value: { providerId: string; modelName: string } | null;
  onChange: (next: { providerId: string; modelName: string }) => void;
  compact?: boolean;
  scope?: ModelPickerScope;
  /**
   * comfyui 图片工作流按「模型族」折叠（2026-10-09 族选档，D-004）：studio 五档归为一个选项
   * （族 ref `comfyui::comfyui-studio-image`，服务端按参考数落档），已退役族隐藏。只在已审计
   * 族 ref 消费链的入口（资产清单工具条）传入；画布 / 设置页保持逐工作流列表。
   */
  comfyImageFamily?: boolean;
  /** 高级手动模式开启后把首个可见候选交回调用方，避免界面已选而请求仍发送自动模式。 */
  selectFirstWhenEmpty?: boolean;
  /**
   * 无可见标签的紧凑入口（制作页页头）使用；原生 select 仍需要稳定的可访问名称。
   * 有可见标签的设置页 / 工具条可以不传。
   */
  ariaLabel?: string;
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
  // owner 层的强制刷新走共享的 catalog 查询：nonce 归零前的每次取数都带 `refresh=1`，落定后
  // 归零回到普通缓存路径（见下面 effect），不把「强制」状态黏在后续的常规重取上。
  const [catalogForcedNonce, setCatalogForcedNonce] = useState(0);
  // 已选模型不在清单里时记下 key 触发一次带 refresh 的补齐拉取；同一个 key 只补一次，
  // 避免拉完还没有时反复请求。system 层记给 remoteModels，owner 层记给 catalog。
  const [mismatchRefreshKey, setMismatchRefreshKey] = useState<string | null>(null);
  // owner 目录强制刷新的落定检测：isFetching 由 true 回 false 且 nonce 未清时归零。
  const prevCatalogFetching = useRef(false);
  // system 层：定义与系统层启用状态（管理员视角）。
  const providers = useQuery({
    queryKey: ["providers"],
    queryFn: () => api<{ providers: ProviderDef[]; configs: ProviderConfig[] }>("/api/providers"),
    enabled: scope === "system",
  });
  // owner 层：可见定义（内置 + 个人）只用来给 stale 值显示名字与静态候选；可选性由 catalog 决定。
  const ownerDefs = useQuery({
    queryKey: ["me-providers"],
    queryFn: () => api<{ providers: ProviderDef[] }>("/api/me/providers"),
    enabled: scope === "owner",
  });
  // owner 层：当前用户生效层的可选模型目录（服务端已按 kind 过滤、已做发现与静态回退）。
  const ownerCatalog = useQuery({
    queryKey: ["me-catalog", kind, catalogForcedNonce],
    queryFn: () =>
      api<{ models: PickerCatalogRow[] }>(
        `/api/me/catalog?kind=${kind}${catalogForcedNonce > 0 ? "&refresh=1" : ""}`,
      ),
    // native_av 不是目录类别（目录只有 text/image/video/tts），模式族分支不依赖目录。
    enabled: scope === "owner" && kind !== "native_av",
    staleTime: 60_000,
  });
  const comfy = useQuery({
    queryKey: ["comfy-files"],
    queryFn: () => api<{ files: ComfyFile[] }>("/api/comfy-files"),
    enabled: kind === "image" || kind === "video" || kind === "native_av",
  });

  // owner 目录的强制刷新落定后把 nonce 归零：归零本身会触发一次普通重取，读的正是刚才
  // 强制刷新写回的缓存，不再打上游。
  useEffect(() => {
    if (
      scope === "owner" &&
      catalogForcedNonce > 0 &&
      prevCatalogFetching.current &&
      !ownerCatalog.isFetching
    ) {
      setCatalogForcedNonce(0);
    }
    prevCatalogFetching.current = ownerCatalog.isFetching;
  }, [catalogForcedNonce, ownerCatalog.isFetching, scope]);

  const enabledIds = new Set(
    (providers.data?.configs ?? []).filter((c) => c.enabled).map((c) => c.providerId),
  );
  const systemLevel1 = (providers.data?.providers ?? []).filter(
    (p) => enabledIds.has(p.id) && p.models.some((m) => m.kind === kind),
  );
  // owner 层的第一级就是目录分组：目录本身就是「生效启用的连接 × 可选模型」，不需要再看配置行。
  const level1 =
    scope === "owner" ? catalogRowsToProviders(ownerCatalog.data?.models ?? []) : systemLevel1;
  // 族折叠开启时把已存的具体档位 ref 归一到族选中态（依赖工作流清单的族标注，未就绪时保持原值）；
  // 后续所有取值都用归一后的值，存储值本身不经此改写。
  const effectiveValue = comfyImageFamily
    ? comfyFamilyPickerValue(value, comfy.data?.files ?? [])
    : value;
  // 值指向的 provider 现在不在第一级里（被停用、或已不声明该类别）：单独列出来，界面上不至于
  // 静默切到别的 provider。它不参与远端清单请求。
  const staleProvider =
    effectiveValue?.providerId &&
    !level1.some((provider) => provider.id === effectiveValue.providerId)
      ? ((scope === "owner"
          ? (ownerDefs.data?.providers ?? [])
          : (providers.data?.providers ?? [])
        ).find((provider) => provider.id === effectiveValue.providerId) ?? null)
      : null;
  const pickerIdentity = `${kind}:${effectiveValue?.providerId ?? ""}:${effectiveValue?.modelName ?? ""}`;

  // 外部值真的变了（换类别、换 provider、换模型）才丢掉草稿选择，否则用户刚点的 provider
  // 会被一次无关的重渲染顶掉。
  useEffect(() => {
    if (pickerIdentity) setDraftProviderId(null);
  }, [pickerIdentity]);

  const selectedProviderId = resolveSelectedProviderId({
    providers: level1,
    kind,
    value: effectiveValue,
    draftProviderId,
  });
  const selectedProvider = level1.find((p) => p.id === selectedProviderId) ?? staleProvider;
  const selectedModelKey =
    effectiveValue?.providerId === selectedProviderId && effectiveValue.modelName
      ? `${selectedProviderId}:${kind}:${effectiveValue.modelName}`
      : "";
  const manualRefreshApplies =
    manualRefresh?.providerId === selectedProviderId && manualRefresh.kind === kind;
  const systemForceRefresh =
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
        `/api/providers/${selectedProviderId}/models?kind=${kind}${systemForceRefresh ? "&refresh=1" : ""}`,
      ),
    // ComfyUI 走工作流文件，不问远端模型清单；stale 的 provider 也不问；owner 层不问。
    enabled:
      scope === "system" &&
      !!selectedProviderId &&
      !staleProvider &&
      selectedProviderId !== "comfyui",
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // 当前值不在拉回的清单里（模型刚发布、上次拉取失败）：带着 refresh 再补一次；同一个 key 只补
  // 一次，补完仍然没有就保持现状，不改用户的选择。owner 层对 catalog 目录做同样的事。
  useEffect(() => {
    if (!selectedModelKey) return;
    const list =
      scope === "owner"
        ? selectedProvider?.models
        : remoteModels.data?.models?.map((model) => ({
            kind: model.kind,
            name: model.name,
            modelName: model.modelName,
          }));
    if (!list) return;
    const hasSelectedModel = list.some((model) => model.modelName === effectiveValue?.modelName);
    if (!hasSelectedModel && mismatchRefreshKey !== selectedModelKey) {
      setMismatchRefreshKey(selectedModelKey);
      if (scope === "owner") setCatalogForcedNonce((current) => current + 1);
    }
  }, [
    effectiveValue?.modelName,
    mismatchRefreshKey,
    remoteModels.data?.models,
    selectedModelKey,
    selectedProvider,
    scope,
  ]);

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
      // owner 层不单独拉远端清单：目录行（含远端发现与静态回退）就在 selectedProvider.models 里，
      // buildModelOptions 会在 remoteModels 缺省时回退到它。
      remoteModels: scope === "owner" ? undefined : remoteModels.data?.models,
      // 只有适配完成的工作流能作为选择项；`status` 缺省视为可用。
      comfyFiles: (comfy.data?.files ?? []).filter((f) => !f.status || f.status === "ready"),
      value: effectiveValue,
      comfyImageFamily,
    }).map((option) => ({
      ...option,
      label: modelDisplayName(option.value, option.label, t, kind),
    }));
  }, [
    comfy.data?.files,
    comfyImageFamily,
    effectiveValue,
    kind,
    remoteModels.data?.models,
    scope,
    selectedProvider,
    t,
  ]);
  // 值不属于当前 provider、或已不在候选里时退回候选项第一项；第一项也没有就空字符串，
  // 由上面的占位 option 兜住。
  const selectedModelValue =
    effectiveValue?.providerId === selectedProviderId &&
    effectiveValue?.modelName &&
    level2.some((m) => m.value === effectiveValue.modelName)
      ? effectiveValue.modelName
      : (level2[0]?.value ?? "");

  useEffect(() => {
    if (
      selectFirstWhenEmpty &&
      !effectiveValue?.modelName &&
      selectedProvider &&
      selectedModelValue
    ) {
      onChange({ providerId: selectedProvider.id, modelName: selectedModelValue });
    }
  }, [
    effectiveValue?.modelName,
    onChange,
    selectFirstWhenEmpty,
    selectedModelValue,
    selectedProvider,
  ]);

  const providerClassName = compact
    ? "input h-9 !w-24 shrink-0 px-2 !py-0 text-10 leading-none text-fg-muted"
    : "input !w-36 shrink-0";
  // 刷新按钮的转圈与禁用态：owner 层看目录查询，system 层看远端清单查询。
  const modelsFetching = scope === "owner" ? ownerCatalog.isFetching : remoteModels.isFetching;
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
        aria-label={ariaLabel}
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
        aria-label={ariaLabel}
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
          disabled={!selectedProvider || modelsFetching}
          onClick={() => {
            if (!selectedProvider) return;
            // owner 层刷新整个 kind 的目录；system 层只刷当前 provider 的清单。
            if (scope === "owner") {
              setCatalogForcedNonce((current) => current + 1);
              return;
            }
            setManualRefresh((current) => ({
              providerId: selectedProvider.id,
              kind,
              nonce: manualRefreshApplies ? (current?.nonce ?? 0) + 1 : 1,
            }));
          }}
        >
          <RefreshCw size={iconSize} className={modelsFetching ? "animate-spin" : ""} />
        </button>
      )}
    </div>
  );
}
