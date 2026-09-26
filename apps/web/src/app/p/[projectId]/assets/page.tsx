"use client";

/**
 * 资产库页的 owner：类型标签、筛选栏、批量生成、资产卡片网格、放大预览、跨项目导入。
 *
 * 数据通道：资产查询（key 由项目 id 与当前剧集过滤拼接）是网格的唯一来源，资产、派生资产、
 * 候选与剧集挂接一次取回，有活动任务时按 `activeOnlyQueryRefetchInterval(4000)` 轮询；剧集、
 * 项目、任务三个查询各查各的，任务查询只在有活动任务时按 1.5s 轮询。写操作全走 mutation：
 * POST `assets/generate`、PATCH 候选选中、三个派生模板端点、PATCH 资产与派生资产的标签。
 * 本页不消费 SSE，进度靠上面的轮询。
 * 状态集合：loading（首次加载铺 `LoadingPanel`）、empty（筛选后为空时给 EmptyState）、
 * error（mutation 失败显示在顶部 `role="alert"` 条里；查询失败交给路由级 `error.tsx`）；
 * 没有 permission_denied 分支。
 * 响应式：网格最小列宽只由 `mediaGridMinColumn(ratio, viewportTier)` 决定——desktop/laptop/tablet
 * 三档读桌面列宽，mobile 读自己的列宽且 16:9、21:9 收成单列；断点来源是
 * `components/home/viewportModel.ts`（768/1024/1440）与 Tailwind 默认 `md`（768，仅用于导入面板）。
 * 动画：`Loader2` 的 `animate-spin` 与 `transition-colors`，都是 HTML 元素上的变换，无常驻动画。
 */

import { AdaptiveMediaRail } from "@/components/AdaptiveMediaRail";
import { MediaLightbox as SharedMediaLightbox } from "@/components/MediaLightbox";

import { AssetCardProcessing } from "@/components/AssetCardProcessing";
import {
  AssetDerivedRows,
  type DerivedAssetPreviewItem,
  type DerivedTemplateKind,
} from "@/components/AssetDerivedRows";
import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import {
  type MediaKind,
  MediaPreview,
  resolveMediaSrc,
  useProjectRatio,
} from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import {
  AssetReferencePanel,
  useAssetReferenceResult,
} from "@/components/assets/AssetReferencePanel";
import { AssetTagPanel } from "@/components/assets/AssetTagPanel";
import { CreateAssetDialog } from "@/components/assets/CreateAssetDialog";
import { useViewportTier } from "@/components/home/viewportModel";
import { mediaGridMinColumn } from "@/components/mediaPreviewLayout";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { projectSummariesQueryOptions } from "@/lib/client/projects";
import {
  addManySelection,
  clearSelection,
  readyIds,
  toggleSelection,
} from "@/lib/client/selection";
import {
  type TaskLike,
  isActiveTask,
  isEquivalentTaskActive,
  taskButtonState,
} from "@/lib/client/taskButtons";
import {
  type TaskSubmissionResponse,
  failureMessage,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Plus, X } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { type EpisodeAssetLink, splitEpisodeAssetIds } from "./assetDefaultVisibilityModel";

interface Asset {
  id: string;
  /** 资产类型，取值见 `TYPES`。 */
  type: string;
  name: string;
  description: string;
  prompt: string;
  /** 生成状态名，`StateChip` 与 `isActiveGenerationState` 都消费它。 */
  generationState: string;
  /** `null` 表示没失败过；非空时由 `AssetCardProcessing` 展示失败原因。 */
  errorReason: string | null;
  /** 生成图路径，`null` = 还没生成出图。存储路径不是 URL，由 `MediaPreview` 解析。 */
  generatedImagePath: string | null;
  /** 参考图路径，`null` = 这张资产没用参考图。 */
  referenceImagePath: string | null;
  /** 结果媒体（视频/音频）路径，图片资产为 `null`。 */
  filePath: string | null;
  /** 设定图种类；不是套图时为 `null`。 */
  sheetKind: string | null;
  /** 用户标签，筛选栏与标签面板共用。 */
  tags: string[];
  /** 项目资源库默认可见；与「本集显式挂载」相对，见 `assetDefaultVisibilityModel`。 */
  projectDefaultVisible: boolean;
}

interface DerivedAsset {
  id: string;
  /** 所属 base 资产 id。 */
  baseAssetId: string;
  /** 派生模板种类，决定卡片里渲染哪一行。 */
  kind: string;
  name: string;
  prompt: string;
  /** 用途说明，展示在派生资产行上。 */
  usageScenario: string;
  generationState: string;
  generatedImagePath: string | null;
  tags: string[];
}

interface AssetPreviewItem {
  name: string;
  prompt: string;
  media: { kind: MediaKind; src: string | null };
  ratio: string;
}

/** 资产类型决定预览读哪个媒体字段：片段类用结果文件当视频，音频用结果文件，其余用生成图或参考图。 */
function assetMedia(asset: Asset): { kind: MediaKind; src: string | null } {
  if (asset.type === "clip" || asset.type === "gameplay_clip") {
    return { kind: "video", src: asset.filePath };
  }
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath };
  return { kind: "image", src: asset.generatedImagePath ?? asset.referenceImagePath };
}

/** 预览画幅：片段类跟随项目画幅，其余用资产设定图自己的画幅（由类型决定）。 */
function assetPreviewRatio(asset: Pick<Asset, "type">, projectRatio: string): string {
  if (asset.type === "clip" || asset.type === "gameplay_clip") return projectRatio;
  return assetSheetAspectForType(asset.type);
}

/** 资产的放大预览项：媒体、画幅与提示词一起交给共享 lightbox。 */
function assetLightboxPreview(asset: Asset, projectRatio: string): AssetPreviewItem {
  return {
    name: asset.name,
    prompt: asset.prompt,
    media: assetMedia(asset),
    ratio: assetPreviewRatio(asset, projectRatio),
  };
}

/**
 * 候选素材的放大预览项。
 *
 * 候选没有自己的提示词，`prompt` 传空串；`name` 与 `ratio` 由调用方给（资产名或派生资产标题、
 * 该卡片用的画幅），保证图下的说明与卡片上一致。
 */
function candidateLightboxPreview(
  candidate: MediaCandidate,
  name: string,
  kind: MediaKind,
  ratio: string,
): AssetPreviewItem {
  return {
    name,
    prompt: "",
    media: { kind, src: candidate.filePath },
    ratio,
  };
}

/** 未生成判定：既没有生成图也没有结果文件，两个字段都为 `null` 才算。 */
function isUngenerated(asset: Asset): boolean {
  return asset.generatedImagePath == null && asset.filePath == null;
}

/** 把派生资产行给出的预览项换成页面内部的预览结构，字段一一对应。 */
function fromDerivedPreviewItem(item: DerivedAssetPreviewItem): AssetPreviewItem {
  return {
    name: item.title,
    prompt: item.prompt,
    media: { kind: item.kind, src: item.src },
    ratio: item.ratio,
  };
}

/**
 * 该资产是否已有一个等效的资产图生成任务在跑。
 *
 * 判重只看任务类型与 `relatedObject`（`asset_image_generation` + 资产 id），比的是活动态
 * （pending/running）；不做 model 与 payload 的比较（客户端拿到的任务列表字段有限）。
 * 服务端的 `createOrReuseActive` 是最后一道闸门，这里提前剔除是为了让按钮计数、全选与卡片状态
 * 一致，不做服务端判重的替代。
 */
function isAssetImageTaskActive(tasks: TaskLike[], assetId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: assetId },
  });
}

/**
 * 资产类型全集，顺序就是标签条顺序。
 *
 * 后三个（实机片段、卡面、界面截图）只有 `game_promo` 项目才出现，见 `visibleTypes`。
 */
const TYPES = [
  "character",
  "scene",
  "prop",
  "clip",
  "audio",
  "gameplay_clip",
  "card_art",
  "ui_capture",
] as const;
type AssetType = (typeof TYPES)[number];

/**
 * 资产库页：标签条决定 `typeFilter`，筛选栏决定剧集、关键字与标签，网格按剧集分组渲染。
 *
 * 勾选集合与生成按钮的关系：只有「未生成且没有活动任务」的资产能被选中或计入批量生成
 * （`readyIds` 会再过一遍），所以按钮上的计数与 `selected` 大小可能不同。
 */
export default function AssetsPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const ratio = useProjectRatio(projectId);
  // §7.4：网格最小列宽按集合画幅与视口档位由 `mediaGridMinColumn` 解析（唯一数值 owner），
  // 页面不写死 §7.4 的函数表。这里集合画幅就是项目画幅，因为卡片已经按它预览
  // （`assetPreviewRatio`），符合 §7.3「一个集合一个视口画幅」。
  const viewportTier = useViewportTier();
  const gridColumn = mediaGridMinColumn(ratio, viewportTier);
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");
  const [episodeFilter, setEpisodeFilter] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const projectType = project.data?.project.projectType ?? "comic_drama";
  // 标签条按项目类型裁剪：只有 game_promo 才显示实机片段、卡面与界面截图
  const visibleTypes = useMemo(() => {
    if (projectType === "game_promo") {
      return TYPES;
    }
    return TYPES.filter(
      (type) => type !== "gameplay_clip" && type !== "card_art" && type !== "ui_capture",
    );
  }, [projectType]);
  const [preview, setPreview] = useState<AssetPreviewItem | null>(null);
  const [reference, setReference] = useState<{ assetId: string; assetKind: "asset" } | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
  });
  const data = useQuery({
    // key 的第三段是剧集过滤值；未选剧集时带上 projectLibrary=1 取整个项目库
    queryKey: ["assets", projectId, episodeFilter ?? "all"],
    queryFn: () =>
      api<{
        assets: Asset[];
        derivedAssets: DerivedAsset[];
        mediaCandidates: MediaCandidate[];
        links: EpisodeAssetLink[];
      }>(
        episodeFilter
          ? `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeFilter}&projectLibrary=1`
          : `/api/projects/${projectId}/assets`,
      ),
    // 4000ms 轮询只在返回体里还有 pending/queued/running/generating 时生效，都完成就停
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    // 有活动任务时 1.5s 一次，用来及时切换卡片的生成态与按钮状态
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const generate = useMutation({
    // 服务端按 assetIds 批量建任务；失败明细通过 summarizeTaskSubmission 逐条显示
    mutationFn: (assetIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json: { assetIds },
      }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const selectCandidate = useMutation({
    // 选中候选由媒体候选接口落库，返回后只失效资产查询，缓存重建由查询自己负责
    mutationFn: (input: { candidateId: string; assetId: string }) =>
      api(`/api/projects/${projectId}/media-candidates/${input.candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const deriveTemplate = useMutation({
    // 三种派生模板各有一个端点，种类到端点的映射就写在这里，别处不再判断
    mutationFn: async ({
      assetId,
      kind,
    }: {
      assetId: string;
      kind: DerivedTemplateKind;
    }) => {
      const endpoint =
        kind === "pose"
          ? `/api/projects/${projectId}/assets/${assetId}/derive-three-view`
          : kind === "expression_grid"
            ? `/api/projects/${projectId}/assets/${assetId}/derive-expression-grid`
            : `/api/projects/${projectId}/assets/${assetId}/derive-costume-prop-sheet`;
      const result = await api<{ taskSubmission: TaskSubmissionResponse }>(endpoint, {
        method: "POST",
      });
      return result.taskSubmission;
    },
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const updateAssetTags = useMutation({
    mutationFn: ({ assetId, tags }: { assetId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/${assetId}`, { method: "PATCH", json: { tags } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });
  const updateDerivedTags = useMutation({
    mutationFn: ({ derivedId, tags }: { derivedId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedId}`, {
        method: "PATCH",
        json: { tags },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const typeLabels: Record<AssetType, string> = {
    character: t.characters,
    scene: t.scenes,
    prop: t.props,
    clip: t.clips,
    audio: t.audio,
    gameplay_clip: t.gameplayClips,
    card_art: t.cardArt,
    ui_capture: t.uiCaptures,
  };

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const asset of data.data?.assets ?? []) {
      for (const tag of asset.tags ?? []) set.add(tag);
    }
    for (const derived of data.data?.derivedAssets ?? []) {
      for (const tag of derived.tags ?? []) set.add(tag);
    }
    return [...set].sort();
  }, [data.data?.assets, data.data?.derivedAssets]);

  const filtered = useMemo(() => {
    const pool = data.data?.assets.filter((a) => a.type === typeFilter) ?? [];
    const tagSet = new Set(tagFilter);
    const kw = keyword.trim().toLowerCase();
    return pool.filter(
      (a) =>
        (tagSet.size === 0 || (a.tags ?? []).some((tag) => tagSet.has(tag))) &&
        (kw === "" ||
          a.name.toLowerCase().includes(kw) ||
          a.description.toLowerCase().includes(kw)),
    );
  }, [data.data?.assets, typeFilter, tagFilter, keyword]);
  const searchParams = useSearchParams();
  const requestedId = searchParams.get("objectId");
  const requestedKind = searchParams.get("objectKind");
  const appliedTarget = useRef<string | null>(null);
  const scrolledTarget = useRef<string | null>(null);
  // 深链：从画布或任务带 `objectId` 进来时，先把它所属的类型标签切过去，再清掉剧集、关键字与
  // 标签筛选——否则目标资产会被筛掉看不见。同一个目标只应用一次（`appliedTarget` 去重），
  // 之后的用户操作不再被覆盖。派生资产要换成它的 base 资产再找类型。
  useEffect(() => {
    if (!requestedId || !data.data || appliedTarget.current === `${requestedKind}:${requestedId}`)
      return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    const asset = data.data.assets.find((item) => item.id === baseId);
    if (!asset) return;
    appliedTarget.current = `${requestedKind}:${requestedId}`;
    const nextType = TYPES.find((type) => type === asset.type);
    if (nextType) setTypeFilter(nextType);
    setEpisodeFilter("");
    setKeyword("");
    setTagFilter([]);
  }, [requestedId, requestedKind, data.data]);
  // 滚动同样只做一次（`scrolledTarget`）：必须等数据到达、并且类型标签已经切到目标所属类型
  // （上一个副作用的产物）再滚，否则元素还没渲染出来。
  useEffect(() => {
    const target = `${requestedKind}:${requestedId}`;
    if (!requestedId || scrolledTarget.current === target) return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data?.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    if (data.data?.assets.find((asset) => asset.id === baseId)?.type !== typeFilter) return;
    const element = document.getElementById(`asset-${baseId}`);
    if (element) {
      element.scrollIntoView({ block: "nearest" });
      scrolledTarget.current = target;
    }
  }, [requestedId, requestedKind, typeFilter, data.data]);
  const derivedByBase = useMemo(() => {
    const map = new Map<string, DerivedAsset[]>();
    for (const d of data.data?.derivedAssets ?? []) {
      map.set(d.baseAssetId, [...(map.get(d.baseAssetId) ?? []), d]);
    }
    return map;
  }, [data.data?.derivedAssets]);
  const candidatesByTarget = useMemo(
    () => groupMediaCandidates(data.data?.mediaCandidates ?? []),
    [data.data?.mediaCandidates],
  );

  /** 按剧集看图：把项目库的并集拆成「本集已用」（显式挂载）与「项目资源库」（默认可见）两段。
   *  没选剧集时只有一段不分区。空段不渲染标题，两段都空时交给下面的 EmptyState。 */
  const gridSections = useMemo(() => {
    if (!episodeFilter) {
      return [{ key: "all", label: null as string | null, assets: filtered }];
    }
    const byId = new Map(filtered.map((asset) => [asset.id, asset]));
    const pick = (ids: string[]) =>
      ids.map((id) => byId.get(id)).filter((asset): asset is Asset => Boolean(asset));
    const groups = splitEpisodeAssetIds(
      data.data?.links ?? [],
      (data.data?.assets ?? []).map((asset) => asset.id),
      (data.data?.derivedAssets ?? []).map((derived) => derived.id),
    );
    const sections: { key: string; label: string | null; assets: Asset[] }[] = [];
    const used = pick(groups.used.assets);
    const library = pick(groups.library.assets);
    if (used.length > 0) sections.push({ key: "used", label: t.usedInEpisode, assets: used });
    if (library.length > 0)
      sections.push({ key: "library", label: t.projectLibrary, assets: library });
    return sections;
  }, [episodeFilter, filtered, data.data?.assets, data.data?.derivedAssets, data.data?.links, t]);

  function toggle(id: string) {
    setSelected((prev) => toggleSelection(prev, id));
  }
  /** 全选当前筛选结果里「未生成且没有活动任务」的资产，已有任务的不会被选中。 */
  function selectAllUngenerated() {
    setSelected((prev) =>
      addManySelection(
        prev,
        filtered
          .filter((a) => isUngenerated(a) && !isAssetImageTaskActive(tasks.data?.tasks ?? [], a.id))
          .map((a) => a.id),
      ),
    );
  }
  /** 提交批量生成；`readyIds` 再过一遍活动任务，全部被剔掉时直接返回，不发空请求。提交后清空勾选。 */
  function generateSelected() {
    const ids = readyIds(
      filtered,
      selected,
      (asset) => asset.id,
      (asset) => !isAssetImageTaskActive(tasks.data?.tasks ?? [], asset.id),
    );
    if (ids.length === 0) return;
    generate.mutate(ids);
    setSelected(clearSelection());
  }
  const taskRows = tasks.data?.tasks ?? [];
  const selectableUngeneratedCount = filtered.filter(
    (asset) => isUngenerated(asset) && !isAssetImageTaskActive(taskRows, asset.id),
  ).length;
  const selectedReadyCount = [...selected].filter(
    (id) => !isAssetImageTaskActive(taskRows, id),
  ).length;
  const batchState = taskButtonState({
    label: `${t.generateSelected}${selected.size > 0 ? ` (${selected.size})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: selectedReadyCount === 0,
    active: selected.size > 0 && selectedReadyCount === 0,
    submitting: generate.isPending,
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-20 font-medium text-fg-heading">{t.assets}</h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={`btn-ghost btn-sm ${showImport ? "bg-chip text-fg-heading" : ""}`}
            onClick={() => setShowImport((prev) => !prev)}
          >
            <Download size={14} />
            {t.importFromProject}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} />
            {t.newAsset}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1 border-b border-line">
        {visibleTypes.map((type) => (
          <button
            type="button"
            key={type}
            className={`tab ${typeFilter === type ? "tab-active" : ""}`}
            onClick={() => setTypeFilter(type)}
          >
            {typeLabels[type]}
          </button>
        ))}
      </div>

      {showImport && (
        <ImportRow projectId={projectId} ratio={ratio} onClose={() => setShowImport(false)} />
      )}

      {/* 筛选与批量操作合成一条工具栏：左侧是剧集、关键字、标签，右侧是全选与生成 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="input h-8 w-auto"
            value={episodeFilter ?? ""}
            onChange={(event) => setEpisodeFilter(event.target.value || null)}
            aria-label={t.allEpisodes}
          >
            <option value="">{t.allEpisodes}</option>
            {(episodes.data?.episodes ?? []).map((ep) => (
              <option key={ep.id} value={ep.id}>
                EP{ep.episode} · {ep.name}
              </option>
            ))}
          </select>
          <input
            className="input h-8 w-52"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder={t.searchAssets}
            aria-label={t.searchAssets}
          />
          {availableTags.length > 0 && (
            <AssetTagPanel
              mode="filter"
              tags={availableTags}
              selected={tagFilter}
              onToggle={(tag) =>
                setTagFilter((prev) =>
                  prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
                )
              }
              onClear={() => setTagFilter([])}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={selectableUngeneratedCount === 0}
            onClick={selectAllUngenerated}
          >
            {t.selectAllUngenerated}
            {selectableUngeneratedCount > 0 ? ` (${selectableUngeneratedCount})` : ""}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={batchState.disabled}
            onClick={generateSelected}
          >
            {batchState.busy && <Loader2 size={12} className="animate-spin" />}
            {batchState.label}
          </button>
          {selected.size > 0 && (
            <>
              <span className="text-12 text-fg-subtle">
                {selected.size} {t.selectedCount}
              </span>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setSelected(clearSelection())}
              >
                {t.clearSelection}
              </button>
            </>
          )}
        </div>
      </div>

      {operationMessage && (
        <div
          role="alert"
          className="rounded-xl border border-status-danger-border bg-status-danger-soft p-3 text-14 text-status-danger-fg"
        >
          {operationMessage}
        </div>
      )}

      {data.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : (
        <div className="space-y-4">
          {gridSections.map((section) => (
            <div key={section.key} className="space-y-2">
              {section.label && (
                <h2 className="text-14 font-medium text-fg-muted">{section.label}</h2>
              )}
              <div
                className="grid gap-4"
                style={{
                  // §7.4: 最小列宽只有一个 owner —— `mediaGridMinColumn(ratio, tier)`。
                  // 页面不写死表值；`--asset-grid-min` 由该函数按集合比例与视口档位解析，
                  // 16:9 / 21:9 在 mobile 档返回 singleColumn（表值「100%（单列）」）。
                  ["--asset-grid-min" as string]: `${gridColumn.minPx}px`,
                  gridTemplateColumns: gridColumn.singleColumn
                    ? "minmax(0, 1fr)"
                    : "repeat(auto-fill, minmax(var(--asset-grid-min), 1fr))",
                }}
              >
                {section.assets.map((asset) => (
                  <AssetCard
                    key={asset.id}
                    projectId={projectId}
                    asset={asset}
                    ratio={ratio}
                    derived={derivedByBase.get(asset.id) ?? []}
                    assetCandidates={candidatesByTarget.get(`asset:${asset.id}:image`) ?? []}
                    derivedCandidatesById={candidatesByTarget}
                    selected={selected.has(asset.id)}
                    onToggle={() => toggle(asset.id)}
                    onSelectCandidate={(candidateId) =>
                      selectCandidate.mutate({ candidateId, assetId: asset.id })
                    }
                    candidatePending={
                      selectCandidate.isPending && selectCandidate.variables?.assetId === asset.id
                    }
                    onOpenPreview={(item) => setPreview(item ?? assetLightboxPreview(asset, ratio))}
                    active={isAssetImageTaskActive(taskRows, asset.id)}
                    onDeriveTemplate={(kind) => deriveTemplate.mutate({ assetId: asset.id, kind })}
                    derivePendingKind={
                      deriveTemplate.isPending && deriveTemplate.variables?.assetId === asset.id
                        ? deriveTemplate.variables.kind
                        : null
                    }
                    onOpenReference={() => setReference({ assetId: asset.id, assetKind: "asset" })}
                    onUpdateTags={(tags) => updateAssetTags.mutate({ assetId: asset.id, tags })}
                    onUpdateDerivedTags={(derivedId, tags) =>
                      updateDerivedTags.mutate({ derivedId, tags })
                    }
                  />
                ))}
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="col-span-2">
              <EmptyState
                spec={{
                  variant: "template_gallery",
                  iconKey: "plus",
                  titleKey: "workflowEmptyAssetsTitle",
                  bodyKey: "workflowEmptyAssetsBody",
                  primaryCta: {
                    labelKey: "workflowEmptyAssetsCta",
                    onClick: () => setCreateOpen(true),
                  },
                }}
              />
            </div>
          )}
        </div>
      )}

      {preview && (
        <AssetLightbox projectId={projectId} preview={preview} onClose={() => setPreview(null)} />
      )}
      {reference && (
        <AssetReferencePanel
          projectId={projectId}
          assetId={reference.assetId}
          assetKind={reference.assetKind}
          onClose={() => setReference(null)}
        />
      )}
      {createOpen && (
        <CreateAssetDialog
          projectId={projectId}
          defaultType={typeFilter}
          onClose={() => setCreateOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * 候选素材按 `${targetKind}:${targetId}:${mediaKind}` 分组。
 *
 * 三个字段缺一个的候选直接跳过（历史行可能没有目标信息）；返回值同时喂给资产卡的图片候选条与
 * 派生资产行（后者用 `derived_asset:<id>:<kind>` 取自己的那组）。
 */
function groupMediaCandidates(candidates: MediaCandidate[]) {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}

/**
 * 放大预览浮层：整张图或视频，下方跟提示词。只把页面内部的预览结构适配成共享 `MediaLightbox`
 * 的 props，媒体展示与失败兜底都归那个组件。
 */
function AssetLightbox({
  projectId,
  preview,
  onClose,
}: { projectId: string; preview: AssetPreviewItem; onClose: () => void }) {
  return (
    <SharedMediaLightbox
      projectId={projectId}
      src={preview.media.src}
      kind={preview.media.kind}
      ratio={preview.ratio}
      title={preview.name}
      prompt={preview.prompt}
      onClose={onClose}
    />
  );
}

/**
 * 跨项目导入面板的源资产过滤：类型支持 `all`，名称匹配先做 trim 与小写化，与其它筛选器同口径。
 */
function filterCrossProjectAssets(
  assets: Asset[],
  typeFilter: AssetType | "all",
  nameFilter: string,
): Asset[] {
  const normalizedName = nameFilter.trim().toLocaleLowerCase();
  return assets.filter(
    (asset) =>
      (typeFilter === "all" || asset.type === typeFilter) &&
      (normalizedName === "" || asset.name.toLocaleLowerCase().includes(normalizedName)),
  );
}

/**
 * 跨项目导入面板：挑源项目、筛源资产、勾选缩略图，然后逐条调 `assets/import` 复用过去。
 *
 * 导入是每条一个 POST（`Promise.all`），没有部分成功的汇总提示；全部成功后才清空勾选并失效
 * 本项目的资产查询。当前项目永远不出现在源项目下拉里（自己导自己没有意义）。
 */
function ImportRow({
  projectId,
  ratio,
  onClose,
}: {
  projectId: string;
  ratio: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [sourceProjectId, setSourceProjectId] = useState("");
  const [importTypeFilter, setImportTypeFilter] = useState<AssetType | "all">("all");
  const [importNameFilter, setImportNameFilter] = useState("");
  const [selectedImportIds, setSelectedImportIds] = useState<Set<string>>(new Set());

  // D-007/D-016：跨项目导入读共享的项目摘要 owner，页面不留一份自己的 projects key，
  // 免得与首页项目架出现两份口径。
  const projects = useQuery(projectSummariesQueryOptions());
  const others = (projects.data?.projects ?? []).filter((p) => p.id !== projectId);

  const sourceAssets = useQuery({
    queryKey: ["assets", sourceProjectId],
    queryFn: () => api<{ assets: Asset[] }>(`/api/projects/${sourceProjectId}/assets`),
    enabled: sourceProjectId !== "",
  });
  const filteredSourceAssets = useMemo(
    () =>
      filterCrossProjectAssets(sourceAssets.data?.assets ?? [], importTypeFilter, importNameFilter),
    [sourceAssets.data?.assets, importTypeFilter, importNameFilter],
  );

  const importMut = useMutation({
    mutationFn: (assetIds: string[]) =>
      Promise.all(
        assetIds.map((assetId) =>
          api(`/api/projects/${projectId}/assets/import`, {
            method: "POST",
            json: { sourceProjectId, sourceAssetId: assetId },
          }),
        ),
      ),
    onSuccess: () => {
      setSelectedImportIds(new Set());
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  function toggleImportAsset(assetId: string) {
    setSelectedImportIds((current) => {
      const next = new Set(current);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }

  function importSelectedAssets() {
    const assetIds = [...selectedImportIds];
    if (sourceProjectId === "" || assetIds.length === 0) return;
    importMut.mutate(assetIds);
  }

  return (
    <section className="panel space-y-3 p-4" aria-label={t.importFromProject}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-14 font-medium text-fg-heading">{t.importFromProject}</h2>
          <p className="text-12 text-fg-subtle">{t.importSelectAssetsHint}</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            className="input min-w-44"
            value={sourceProjectId}
            onChange={(e) => {
              setSourceProjectId(e.target.value);
              setSelectedImportIds(new Set());
              setImportTypeFilter("all");
              setImportNameFilter("");
            }}
            aria-label={t.chooseProject}
          >
            <option value="">{others.length === 0 ? t.noOtherProjects : t.chooseProject}</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {onClose && (
            <button
              type="button"
              className="btn-ghost btn-xs text-fg-muted"
              onClick={onClose}
              aria-label={t.close}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {sourceProjectId !== "" && (
        <>
          <div className="grid gap-2 md:grid-cols-[10rem_minmax(0,1fr)_auto]">
            <select
              className="input"
              value={importTypeFilter}
              onChange={(event) => setImportTypeFilter(event.target.value as AssetType | "all")}
              aria-label={t.importTypeAria}
            >
              <option value="all">{t.importAllTypes}</option>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
            <input
              className="input"
              value={importNameFilter}
              onChange={(event) => setImportNameFilter(event.target.value)}
              placeholder={t.importNameFilterPlaceholder}
              aria-label={t.importNameFilterAria}
            />
            <button
              type="button"
              className="btn"
              disabled={selectedImportIds.size === 0 || importMut.isPending}
              onClick={importSelectedAssets}
            >
              {importMut.isPending ? t.generating : t.importAction}
              {selectedImportIds.size > 0 ? ` (${selectedImportIds.size})` : ""}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {filteredSourceAssets.map((asset) => {
              const media = assetMedia(asset);
              return (
                <label
                  key={asset.id}
                  className={`group cursor-pointer rounded-xl border p-2 transition-colors ${
                    selectedImportIds.has(asset.id)
                      ? "border-accent bg-accent-soft"
                      : "border-line hover:border-line-strong"
                  }`}
                >
                  <div className="relative">
                    <MediaPreview
                      projectId={sourceProjectId}
                      src={media.src}
                      kind={media.kind}
                      ratio={assetPreviewRatio(asset, ratio)}
                      state={asset.generationState}
                      alt={asset.name}
                      frame="card"
                      className="w-full"
                    />
                    <input
                      type="checkbox"
                      className="absolute left-2 top-2"
                      checked={selectedImportIds.has(asset.id)}
                      onChange={() => toggleImportAsset(asset.id)}
                      aria-label={asset.name}
                    />
                  </div>
                  <p className="mt-1 truncate text-12 text-fg">{asset.name}</p>
                  <p className="truncate text-10 text-fg-subtle">{asset.type}</p>
                </label>
              );
            })}
            {filteredSourceAssets.length === 0 && (
              <p className="col-span-full text-12 text-fg-subtle">{t.empty}</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * 单张资产卡片：左列媒体轨、右侧处理面板、标签、图片候选条与派生资产行。
 *
 * 音频资产不渲染左侧媒体轨，改用卡片内的音频播放器；所有写操作都由父级传进来，卡片自己不发请求。
 */
function AssetCard({
  projectId,
  asset,
  ratio: projectRatio,
  derived,
  assetCandidates,
  derivedCandidatesById,
  selected,
  onToggle,
  onSelectCandidate,
  candidatePending,
  onOpenPreview,
  active,
  onDeriveTemplate,
  derivePendingKind,
  onOpenReference,
  onUpdateTags,
  onUpdateDerivedTags,
}: {
  projectId: string;
  asset: Asset;
  ratio: string;
  derived: DerivedAsset[];
  assetCandidates: MediaCandidate[];
  derivedCandidatesById: Map<string, MediaCandidate[]>;
  selected: boolean;
  onToggle: () => void;
  onSelectCandidate: (candidateId: string) => void;
  candidatePending: boolean;
  onOpenPreview: (preview?: AssetPreviewItem) => void;
  active: boolean;
  onDeriveTemplate: (kind: DerivedTemplateKind) => void;
  derivePendingKind: string | null;
  onOpenReference: () => void;
  onUpdateTags: (tags: string[]) => void;
  onUpdateDerivedTags: (derivedId: string, tags: string[]) => void;
}) {
  const { t } = useI18n();
  const media = assetMedia(asset);
  // base 资产与它的派生资产共用资产本体的画幅（派生行不另算比例）
  const ratio = assetPreviewRatio(asset, projectRatio);

  // `active` 由父级的任务表判定，再叠加资产自身的状态：任务刚开始但状态字段还没更新时也算在跑
  const taskActive = active || isActiveGenerationState(asset.generationState);
  const referenceQuery = useAssetReferenceResult(projectId, asset.id, "asset");
  // 参考面板的计数是各剧集分组里的条目总数；查询未命中时按 0 处理，徽标就不显示
  const referenceCount = referenceQuery.data?.found
    ? referenceQuery.data.byEpisode.reduce((n, group) => n + group.items.length, 0)
    : 0;

  return (
    <div
      id={`asset-${asset.id}`}
      className="panel result-surface result-structured flex min-w-0 items-stretch gap-3 overflow-hidden rounded-xl p-4"
    >
      {media.kind !== "audio" && (
        <AdaptiveMediaRail
          projectId={projectId}
          src={media.src}
          kind={media.kind}
          ratio={ratio}
          state={asset.generationState}
          alt={asset.name}
          onClick={media.src ? () => onOpenPreview() : undefined}
        />
      )}
      <div className="min-w-0 flex-1 space-y-2">
        <AssetCardProcessing
          projectId={projectId}
          asset={asset}
          active={taskActive}
          headerLeading={
            <div className="flex min-w-0 items-center gap-2">
              <input
                type="checkbox"
                className="shrink-0"
                checked={selected}
                onChange={onToggle}
                aria-label={asset.name}
              />
              <h3 className="truncate font-medium text-fg-heading">{asset.name}</h3>
            </div>
          }
          headerMeta={
            <div className="flex items-center gap-1.5">
              <StateChip state={asset.generationState} />
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={onOpenReference}
                aria-label={`${t.assetReferences}: ${asset.name}`}
              >
                {t.assetReferences}
                {referenceCount > 0 && (
                  <span className="chip ml-1 bg-chip text-fg">{referenceCount}</span>
                )}
              </button>
            </div>
          }
        />
        <AssetTagPanel
          mode="edit"
          tags={asset.tags ?? []}
          onAdd={(tag) => onUpdateTags([...(asset.tags ?? []), tag])}
          onRemove={(tag) => onUpdateTags((asset.tags ?? []).filter((x) => x !== tag))}
        />
        {media.kind === "image" && assetCandidates.length > 0 && (
          <MediaCandidateStrip
            projectId={projectId}
            candidates={assetCandidates}
            kind="image"
            ratio={ratio}
            onSelect={(candidateId) => {
              if (!candidatePending) onSelectCandidate(candidateId);
            }}
            onPreview={(candidate) =>
              onOpenPreview(candidateLightboxPreview(candidate, asset.name, "image", ratio))
            }
          />
        )}
        {media.kind === "audio" && (
          <MediaPreview
            projectId={projectId}
            src={asset.filePath}
            kind="audio"
            ratio={ratio}
            state={asset.generationState}
          />
        )}
        <AssetDerivedRows
          projectId={projectId}
          derived={derived}
          candidatesById={derivedCandidatesById}
          ratio={ratio}
          onSelectCandidate={onSelectCandidate}
          onOpenPreview={(item) => onOpenPreview(fromDerivedPreviewItem(item))}
          baseAsset={asset}
          onDeriveTemplate={onDeriveTemplate}
          derivePendingKind={derivePendingKind}
          renderActions={(d) => (
            <AssetTagPanel
              mode="edit"
              tags={d.tags ?? []}
              onAdd={(tag) => onUpdateDerivedTags(d.id, [...(d.tags ?? []), tag])}
              onRemove={(tag) =>
                onUpdateDerivedTags(
                  d.id,
                  (d.tags ?? []).filter((x) => x !== tag),
                )
              }
            />
          )}
        />
      </div>
    </div>
  );
}
