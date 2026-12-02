"use client";

/**
 * 交付工作台聚焦当前影片／分集，质检证据与结果同区；合集及剪辑工程通过深链进入独立的二级工作区。
 * 页级查询先拉 `tracks`（附质量数据），再按 `scriptEpisodeId` 去重读取剧集详情。装配和合集仍由各自
 * 组件持有。编辑工程导出直接 `fetch`（422 是正常结果），质检证据只读。
 * 无落盘视频时引导去制作；如已有画幅档案则仍展示档案，不展示结果区。变体表只在自身区域横滚。
 * 不变量：被 `src/lib/i18n/dictionaries.test.ts`（剥注释后检查字符串字面量里不得有中文文案）与
 * `src/lib/server/promoLiteralBoundaries.test.ts`（不得用中文字面量做相等比较）按源码文本扫描。
 */

import { LoadingPanel } from "@/components/StageLoadingShell";
import { AssembleAllBar } from "@/components/delivery/AssembleAllBar";
import { AssemblyCell } from "@/components/delivery/AssemblyCell";
import { SeriesCompilationPanel } from "@/components/delivery/SeriesCompilationPanel";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { diagnosticGateStatusText, diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { resolveTrackTake } from "@/lib/server/trackArchiveSelection";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { useParams } from "next/navigation";
import React, { type ReactNode, useEffect, useRef, useState } from "react";
import "./deliveryWorkbench.css";

/** 交付只支持横竖两种画幅；其它比例（如 1:1、4:3）的 track 不进矩阵。 */
const DELIVERY_ASPECTS = ["16:9", "9:16"] as const;
type DeliveryAspect = (typeof DELIVERY_ASPECTS)[number];
/** 筛选维度：叙事风格、风格包、角色、时长、状态。 */
type DeliveryFilterKey = "narrativeStyle" | "stylePack" | "character" | "duration";

/**
 * 没有标注叙事风格 / 风格包时的数据层占位值。
 *
 * 用固定字符串而不是中文，筛选匹配才不会随语言变化；展示时经 `t.deliveryUnlabeled` 换成文案。
 */
const UNLABELED_SENTINEL = "__unlabeled__";

interface DeliveryTrack {
  id: string;
  /** `null` 表示这条轨不属于任何剧集，交付矩阵里直接跳过它。 */
  scriptEpisodeId: string | null;
  /** 同剧集内的排序；决定同画幅有多条轨时默认展示哪一条。 */
  order: number;
  /** 画幅；可能是 `null` 或非交付画幅，非交付画幅不进矩阵。 */
  aspectRatio: string | null;
  /** 时长，单位秒，取简介的 `durationTier`／`durationSec`，都没有才用轨的 `durationSec`。 */
  durationSec: number;
  state: string;
  /** 非空表示这条轨失败过，矩阵按失败展示。 */
  failureReason: string | null;
  /** 当前选中的候选；`null` 表示还没选出成片。 */
  selectedCandidateId: string | null;
}

interface DeliveryCandidate {
  id: string;
  trackId: string;
  /** 产物路径；`null` 表示候选还没落盘，不能采用。 */
  filePath: string | null;
  state: string;
  /** 候选自己的失败原因，与 track 的 `failureReason` 分开判断。 */
  errorReason?: string | null;
  /** 创建时间（毫秒时间戳）；候选标签的序号与时间都取自它，缺失时序号退回 id 顺序、不显示时间。 */
  createdAt?: number;
}

interface DeliveryEpisode {
  id: string;
  /** 剧集序号，用于标题回退文案。 */
  episode: number;
  name: string;
  /** 剧集的结构化数据，片段简介 `clipBrief` 在它里面。 */
  structured: Record<string, unknown>;
}

interface DeliveryData {
  tracks: DeliveryTrack[];
  candidates: DeliveryCandidate[];
  episodes: DeliveryEpisode[];
  /** 质量生命周期数据；服务端没返回时为 `undefined`。 */
  deliveryQuality?: DeliveryQualityData;
  /**
   * 项目原生画幅（`project.videoRatio`）；读取失败或不是交付画幅时为 `null`。
   * 轨道的 `aspectRatio` 在真实数据里常为 `null`（沿用项目画幅），原生画幅是判定「已交付」的依据。
   */
  projectAspectRatio?: string | null;
}

/** 质量门状态；`stale` 与 `unchecked` 也算独立状态，不是「失败」。 */
type DeliveryGateStatus = "pass" | "manual" | "fail" | "stale" | "unchecked" | "pending";

interface DeliveryGateView {
  id: string;
  candidateId: string;
  status: DeliveryGateStatus;
  /** 结论对当前候选是否仍然适用；`stale` 时徽标显示过期色。 */
  applicability?: "current" | "stale" | "legacy_unchecked" | "unchecked";
  /** 人工裁决记录；`reviewer` 与 `reason` 可能为空，展示时各有回退文案。 */
  manualDecision?: { reviewer?: string; reason?: string; decidedAt?: number } | null;
  /** 逐项检查：`source` 是检查器名，`status` 是检查器自己的结论。 */
  checks?: Array<{ id: string; source: string; status: string; detail?: string }>;
}

interface DeliveryTimelineView {
  id: string;
  timelineKey: string;
  aspectRatio: string;
  locale: string;
  status: string;
  /** 计入过期后的有效状态；有它就以它为准，不然用 `status`。 */
  effectiveStatus?: string;
  /** 非空表示时间线已过期，展示原因。 */
  staleReason?: string | null;
  taskId?: string | null;
  errorCode?: string | null;
  outputCandidateId?: string | null;
  items?: Array<{ id: string; order: number; scriptEpisodeId: string; videoTrackId: string }>;
}

interface DeliveryProfileView {
  id: string;
  aspectRatio: string;
  /** 输出分辨率，单位 px。 */
  resolution: { width: number; height: number };
  /** 生成方式：原生生成或母版重构图；缺省按原生生成展示。 */
  mode?: "native_generate" | "master_reframe";
  /** 安全区，取值 0–1 的相对比例；展示时乘 100 转百分比。 */
  safeArea?: { left: number; right: number; top: number; bottom: number };
}

interface DeliveryVariantMemberView {
  id: string;
  candidateId: string;
  /** 本变体在这一维度上的取值（如某个画幅或语言）。 */
  axisValue: string;
  aspectRatio: string;
  locale: string;
  status: string;
  /** 成员自己的质量门结论；为空时按未检查展示。 */
  gateStatus?: string | null;
  isBaseline?: boolean;
  isWinner?: boolean;
  /** 非空表示这个成员是从另一个成员重生成出来的。 */
  supersedesMemberId?: string | null;
  tags?: Record<string, unknown>;
  /** 结果摘要；为空时回退到 `tags` 展示。 */
  outcome?: Record<string, unknown> | null;
}

interface DeliveryVariantGroupView {
  id: string;
  groupKey: string;
  /** 分组维度名，展示在组标题下。 */
  axis: string;
  status: string;
  winnerMemberId?: string | null;
  winnerReviewer?: string | null;
  winnerReason?: string | null;
  winnerAt?: number | null;
  members?: DeliveryVariantMemberView[];
}

interface DeliveryQualityData {
  gates?: DeliveryGateView[];
  timelines?: DeliveryTimelineView[];
  profiles?: DeliveryProfileView[];
  variants?: DeliveryVariantGroupView[];
}

/** 一集在原生画幅下的逐轨交付进度；`pending` 是还没有成片的轨（按 order 升序）。 */
interface DeliveryProgress {
  delivered: number;
  total: number;
  pending: DeliveryTrack[];
}

interface DeliveryGroup {
  episode: DeliveryEpisode;
  progress: DeliveryProgress;
  /** 叙事风格；没有标注时是 `UNLABELED_SENTINEL`。 */
  narrativeStyle: string;
  /** 风格包；没有标注时是 `UNLABELED_SENTINEL`。 */
  stylePack: string;
  /** 本集用到的角色：先取简介的 `castAssetIds`，没有才用 `characterIds`；筛选按值精确匹配。 */
  characters: string[];
  /** 时长文案，带 `s` 后缀；缺数据时为空串。 */
  duration: string;
}

interface DeliveryFilters {
  narrativeStyle: string;
  stylePack: string;
  character: string;
  duration: string;
}

const DELIVERY_ANCHORS = [
  "delivery-films",
  "delivery-quality",
  "delivery-compilation",
  "delivery-exports",
] as const;
type DeliveryAnchor = (typeof DELIVERY_ANCHORS)[number];

function deliveryAnchor(hash: string): DeliveryAnchor | null {
  const id = hash.slice(1);
  return DELIVERY_ANCHORS.find((anchor) => anchor === id) ?? null;
}

export default function DeliveryPage() {
  const { projectId } = useParams<{ projectId: string }>();
  return <DeliveryWorkbench key={projectId} projectId={projectId} />;
}

function DeliveryWorkbench({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n();
  const tracks = useQuery({
    queryKey: ["delivery-tracks", projectId],
    queryFn: () => loadDeliveryData(projectId),
  });
  const [filters, setFilters] = useState<DeliveryFilters>({
    narrativeStyle: "",
    stylePack: "",
    character: "",
    duration: "",
  });
  // 草稿装配开关是页面级状态：影响全部格子的预检与装配请求，草稿成片永不进合集与导出。
  const [draft, setDraft] = useState(false);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState("");
  const [navigation, setNavigation] = useState<{ anchor: DeliveryAnchor | null }>({ anchor: null });
  const workbench = useRef<HTMLDivElement>(null);
  const data = normalizeDeliveryData(tracks.data);
  const hasWorkbench =
    !tracks.isLoading &&
    !tracks.error &&
    (data.candidates.some((candidate) => candidate.filePath) ||
      Boolean(data.deliveryQuality?.timelines?.length));

  useEffect(() => {
    const followHash = () => setNavigation({ anchor: deliveryAnchor(window.location.hash) });
    followHash();
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, []);

  useEffect(() => {
    if (!hasWorkbench) return;
    for (const video of workbench.current?.querySelectorAll("[hidden] video") ?? []) {
      if (video instanceof HTMLVideoElement && !video.paused) video.pause();
    }
    if (!navigation.anchor) return;
    const target = workbench.current?.querySelector<HTMLElement>(`#${navigation.anchor}`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  }, [hasWorkbench, navigation]);

  if (tracks.isLoading) {
    return (
      <DeliveryStatePanel title={t.delivery}>
        <LoadingPanel label={t.loading} />
      </DeliveryStatePanel>
    );
  }

  if (tracks.error) {
    // 权限问题单独一档：重试也没用，所以不给重试按钮，只说明原因
    if (isPermissionDenied(tracks.error)) {
      return <DeliveryStatePanel title={t.deliveryDeniedTitle} message={t.deliveryDeniedMessage} />;
    }

    return (
      <DeliveryStatePanel
        title={t.deliveryErrorTitle}
        message={t.deliveryErrorMessage}
        action={
          <button type="button" className="btn" onClick={() => void tracks.refetch()}>
            {t.retry}
          </button>
        }
      />
    );
  }

  if (!hasWorkbench) {
    const profiles = data.deliveryQuality?.profiles ?? [];
    return (
      <div className="delivery-workbench">
        <PageToolbar title={t.delivery} bleed />
        <div className="delivery-empty-layout" data-has-profiles={profiles.length > 0}>
          <section
            className="panel delivery-empty-guide"
            aria-labelledby="delivery-empty-heading"
            data-testid="delivery-empty-guide"
          >
            <div className="space-y-2">
              <h2 id="delivery-empty-heading" className="text-18 font-medium text-fg-heading">
                {t.deliveryEmptyTitle}
              </h2>
              <p className="text-14 text-fg-subtle">{t.deliveryEmptyMessage}</p>
            </div>
            <a className="btn" href={`/p/${projectId}/production`}>
              {t.deliveryEmptyCta}
            </a>
          </section>
          {profiles.length > 0 && <DeliveryProfilePanel profiles={profiles} />}
        </div>
      </div>
    );
  }

  const groups = buildDeliveryGroups(data);
  const visibleGroups = groups.filter((group) => matchesDeliveryFilters(group, filters));
  const group =
    visibleGroups.find((item) => item.episode.id === selectedEpisodeId) ?? visibleGroups[0];
  const activeAnchor = navigation.anchor ?? "delivery-films";
  const reviewing = activeAnchor === "delivery-films" || activeAnchor === "delivery-quality";
  const anchorLabels = [
    t.deliveryGridTitle,
    t.deliveryGateTitle,
    t.seriesTitle,
    t.deliveryEditingProjectExportAction,
  ];
  const episodeName = (episode: DeliveryEpisode) =>
    episode.name || interpolateMessage(t.deliveryEpisodeFallbackName, { episode: episode.episode });

  return (
    <div className="delivery-workbench" ref={workbench}>
      <PageToolbar title={t.delivery} bleed />
      <nav aria-label={t.delivery}>
        <ul className="delivery-jump-list">
          {DELIVERY_ANCHORS.map((anchor, index) => (
            <li key={anchor}>
              <a
                className="btn-ghost delivery-jump-key"
                href={`#${anchor}`}
                aria-current={anchor === activeAnchor ? "location" : undefined}
                onClick={(event) => {
                  if (
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  )
                    return;
                  event.preventDefault();
                  if (window.location.hash !== `#${anchor}`)
                    window.history.pushState(null, "", `#${anchor}`);
                  setNavigation({ anchor });
                }}
              >
                {anchorLabels[index]}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div hidden={!reviewing}>
        <section id="delivery-films" tabIndex={-1} aria-labelledby="delivery-grid-heading">
          <div className="delivery-selection delivery-control-card panel p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="delivery-grid-heading" className="text-18 font-medium text-fg-heading">
                {t.deliveryGridTitle}
              </h2>
              <span className="text-12 text-fg-subtle tabular-nums">
                {interpolateMessage(t.deliveryGridCount, {
                  shown: visibleGroups.length,
                  total: groups.length,
                })}
              </span>
            </div>
            <label className="delivery-episode-picker text-13 text-fg">
              <span>{t.selectEpisode}</span>
              <select
                className="input w-full"
                value={group?.episode.id ?? ""}
                disabled={!group}
                onChange={(event) => setSelectedEpisodeId(event.target.value)}
              >
                {!group && <option value="">{t.deliveryFilterEmpty}</option>}
                {visibleGroups.map(({ episode }) => (
                  <option key={episode.id} value={episode.id}>
                    {episodeName(episode)}
                  </option>
                ))}
              </select>
            </label>
            <details className="delivery-disclosure">
              <summary>{t.deliveryFilterAria}</summary>
              <DeliveryFilters
                filters={filters}
                options={deliveryFilterOptions(groups)}
                onChange={(key, value) => setFilters((current) => ({ ...current, [key]: value }))}
              />
              {Object.values(filters).some(Boolean) && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() =>
                    setFilters({ narrativeStyle: "", stylePack: "", character: "", duration: "" })
                  }
                >
                  {t.clearFilter}
                </button>
              )}
            </details>
          </div>

          <div className="delivery-review-layout">
            <div className="delivery-film-desk space-y-3">
              <div className="delivery-assembly-controls">
                <AssembleAllBar
                  projectId={projectId}
                  locale={locale}
                  draft={draft}
                  onDraftChange={setDraft}
                />
              </div>
              {group ? (
                <div data-testid="delivery-grid">
                  <DeliveryEpisodeGroup
                    key={group.episode.id}
                    group={group}
                    draft={draft}
                    locale={locale}
                    gates={data.deliveryQuality?.gates ?? []}
                  />
                </div>
              ) : (
                <div
                  className="panel p-5 text-14 text-fg-muted"
                  data-testid="delivery-filter-empty"
                >
                  {groups.length === 0 ? (
                    <>
                      <p>{t.deliveryEmptyMessage}</p>
                      <a className="btn mt-2" href={`/p/${projectId}/production`}>
                        {t.deliveryEmptyCta}
                      </a>
                    </>
                  ) : (
                    t.deliveryFilterEmpty
                  )}
                </div>
              )}
            </div>
            <DeliveryQualityWall
              quality={data.deliveryQuality}
              gateOrigins={buildGateOrigins(data)}
              episodeId={group?.episode.id}
              episodeName={group && episodeName(group.episode)}
            />
          </div>
        </section>
      </div>

      <div hidden={activeAnchor !== "delivery-compilation"}>
        <SeriesCompilationPanel
          projectId={projectId}
          locale={locale}
          episodes={groups.map(({ episode }) => episode)}
        />
      </div>
      <div hidden={activeAnchor !== "delivery-exports"}>
        <DeliveryTimelinePanel
          timelines={data.deliveryQuality?.timelines ?? []}
          projectId={projectId}
        />
      </div>
    </div>
  );
}

/**
 * 拉交付页需要的全部数据：先取 tracks（质量数据搭车返回），再按 `scriptEpisodeId` 去重并发取
 * 每个剧集的详情。
 *
 * 剧集详情是必需的——片段简介（画幅要求、风格包、时长）只在剧集的结构化数据里。代价是剧集数
 * 越多请求越多，且任何一个失败都会让整页进入 error（没有逐剧集兜底）。
 */
async function loadDeliveryData(projectId: string): Promise<DeliveryData> {
  const response = await api<{
    tracks?: DeliveryTrack[];
    candidates?: DeliveryCandidate[];
    deliveryQuality?: DeliveryQualityData;
  }>(`/api/projects/${projectId}/tracks`);
  const tracks = response.tracks ?? [];
  // 项目画幅只用来判定原生画幅；读不到就当未知，不让整页进入 error
  const projectAspectRatio = await (async () => {
    try {
      const result = await api<{ project?: { videoRatio?: string | null } }>(
        `/api/projects/${projectId}`,
      );
      return result.project?.videoRatio ?? null;
    } catch {
      return null;
    }
  })();
  const episodeIds = [
    ...new Set(tracks.map((track) => track.scriptEpisodeId).filter(Boolean)),
  ] as string[];
  const episodeResponses = await Promise.all(
    episodeIds.map((episodeId) =>
      api<{ episode?: DeliveryEpisode }>(`/api/projects/${projectId}/episodes/${episodeId}`),
    ),
  );

  return {
    tracks,
    candidates: response.candidates ?? [],
    deliveryQuality: response.deliveryQuality,
    projectAspectRatio,
    episodes: episodeResponses
      .map((response) => response.episode)
      .filter((episode): episode is DeliveryEpisode => Boolean(episode)),
  };
}

/**
 * 把查询结果收成 `DeliveryData`：整体不是对象、或某字段不是数组时回落到空数组。
 *
 * 容错是有意的——部分响应（老服务端、被裁过的负载）不该让整页崩掉，缺的部分按空处理。
 */
function normalizeDeliveryData(value: unknown): DeliveryData {
  if (!value || typeof value !== "object") return { tracks: [], candidates: [], episodes: [] };
  const data = value as Partial<DeliveryData>;
  return {
    tracks: Array.isArray(data.tracks) ? data.tracks : [],
    candidates: Array.isArray(data.candidates) ? data.candidates : [],
    episodes: Array.isArray(data.episodes) ? data.episodes : [],
    deliveryQuality: normalizeDeliveryQuality(data.deliveryQuality),
    projectAspectRatio:
      typeof data.projectAspectRatio === "string" ? data.projectAspectRatio : null,
  };
}

/** 质量数据整体不是对象（含数组）时返回 `undefined`（表示服务端没给），否则四个集合各自回落空数组。 */
function normalizeDeliveryQuality(value: unknown): DeliveryQualityData | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const quality = value as Partial<DeliveryQualityData>;
  return {
    gates: Array.isArray(quality.gates) ? quality.gates : [],
    timelines: Array.isArray(quality.timelines) ? quality.timelines : [],
    profiles: Array.isArray(quality.profiles) ? quality.profiles : [],
    variants: Array.isArray(quality.variants) ? quality.variants : [],
  };
}

/**
 * 按剧集聚合出矩阵分组（组头信息 + 逐轨采用进度）；每个画幅格的装配状态不在这里算，由 `AssemblyCell` 读预检。
 *
 * 规则：
 * 0. 项目原生画幅已知时，`aspectRatio` 为空的轨沿用原生画幅，进度只统计原生画幅下的轨；
 * 1. 没有 `scriptEpisodeId` 的 track 直接跳过（不属于任何剧集，矩阵没有它的位置）；
 * 2. 找不到剧集详情（被删或列表接口没返回）的整组丢弃——没有片段简介就无法给组头标注。
 */
function buildDeliveryGroups(data: DeliveryData): DeliveryGroup[] {
  const episodesById = new Map(data.episodes.map((episode) => [episode.id, episode]));
  const nativeAspect = normalizeAspect(data.projectAspectRatio ?? null);
  const tracksByEpisode = new Map<string, DeliveryTrack[]>();
  for (const track of data.tracks) {
    if (!track.scriptEpisodeId) continue;
    tracksByEpisode.set(track.scriptEpisodeId, [
      ...(tracksByEpisode.get(track.scriptEpisodeId) ?? []),
      track,
    ]);
  }

  return (
    [...tracksByEpisode.entries()]
      .map(([episodeId, tracks]) => {
        const episode = episodesById.get(episodeId);
        if (!episode) return null;
        const brief = readClipBrief(episode);
        const requiredAspects = readRequiredAspects(brief, nativeAspect);
        // 进度统计原生画幅下的全部轨（原生画幅未知时退到必需画幅）
        const countedAspects: readonly DeliveryAspect[] = nativeAspect
          ? [nativeAspect]
          : requiredAspects;
        const countedTracks = tracks
          .filter((track) => {
            const aspect =
              normalizeAspect(track.aspectRatio) ?? (track.aspectRatio ? null : nativeAspect);
            return aspect !== null && countedAspects.includes(aspect);
          })
          .sort((left, right) => left.order - right.order);
        const pendingTracks = countedTracks.filter(
          (track) =>
            !resolveTrackTake(
              {
                id: track.id,
                order: track.order,
                selectedCandidateId: track.selectedCandidateId,
                state: track.state,
              },
              data.candidates.filter((item) => item.trackId === track.id),
            ),
        );
        const progress: DeliveryProgress = {
          delivered: countedTracks.length - pendingTracks.length,
          total: countedTracks.length,
          pending: pendingTracks,
        };
        return {
          episode,
          progress,
          narrativeStyle: readString(brief.narrativeStyleId) || UNLABELED_SENTINEL,
          stylePack:
            readString(brief.stylePackId) ||
            readString(brief.sceneStyleId) ||
            readString(brief.sceneStyle) ||
            UNLABELED_SENTINEL,
          characters: readStrings(brief.castAssetIds ?? brief.characterIds),
          duration: formatDuration(
            brief.durationTier ?? brief.durationSec ?? tracks[0]?.durationSec,
          ),
        } satisfies DeliveryGroup;
      })
      .filter((group): group is DeliveryGroup => Boolean(group))
      // 轨道响应的顺序是数据顺序（真实项目里集是乱序的），卡片一律按集号升序
      .sort((left, right) => left.episode.episode - right.episode.episode)
  );
}

/** 一条门禁在界面上的归属：第几集第几条轨（候选序号可得时附上）；映射不到时为 `null`。 */
interface DeliveryGateOrigin {
  episodeId: string;
  episode: number;
  track: number | null;
  candidate: number | null;
}

/**
 * 门禁 id → 归属：门禁只记候选 id，经「候选 → 轨 → 集」映射成「第 N 集 · 第 M 条轨」，
 * 候选序号与候选标签同口径（同轨内按创建时间升序，同时间按 id）。
 */
function buildGateOrigins(data: DeliveryData): Map<string, DeliveryGateOrigin | null> {
  const tracksById = new Map(data.tracks.map((track) => [track.id, track]));
  const episodesById = new Map(data.episodes.map((episode) => [episode.id, episode]));
  const candidatesById = new Map(data.candidates.map((candidate) => [candidate.id, candidate]));
  const outputsByCandidate = new Map<string, DeliveryEpisode>();
  for (const timeline of data.deliveryQuality?.timelines ?? []) {
    const episodeId = timeline.items?.[0]?.scriptEpisodeId;
    const episode = episodeId && episodesById.get(episodeId);
    if (
      timeline.outputCandidateId &&
      episode &&
      timeline.items?.every((item) => item.scriptEpisodeId === episodeId)
    ) {
      outputsByCandidate.set(timeline.outputCandidateId, episode);
    }
  }
  const origins = new Map<string, DeliveryGateOrigin | null>();
  for (const gate of data.deliveryQuality?.gates ?? []) {
    const candidate = candidatesById.get(gate.candidateId);
    const track = candidate ? tracksById.get(candidate.trackId) : undefined;
    const episode = track?.scriptEpisodeId ? episodesById.get(track.scriptEpisodeId) : undefined;
    if (!candidate || !track || !episode) {
      const outputEpisode = outputsByCandidate.get(gate.candidateId);
      origins.set(
        gate.id,
        outputEpisode
          ? {
              episodeId: outputEpisode.id,
              episode: outputEpisode.episode,
              track: null,
              candidate: null,
            }
          : null,
      );
      continue;
    }
    const siblings = data.candidates
      .filter((item) => item.trackId === track.id)
      .sort(
        (left, right) =>
          (left.createdAt ?? 0) - (right.createdAt ?? 0) || left.id.localeCompare(right.id),
      );
    origins.set(gate.id, {
      episodeId: episode.id,
      episode: episode.episode,
      track: track.order + 1,
      candidate:
        siblings.length > 0 ? siblings.findIndex((item) => item.id === candidate.id) + 1 : null,
    });
  }
  return origins;
}

/** 四个筛选维度都是「空值 = 不过滤」，AND 关系；角色用包含判断，因为一个剧集可以有多个角色。 */
function matchesDeliveryFilters(group: DeliveryGroup, filters: DeliveryFilters): boolean {
  return (
    (!filters.narrativeStyle || group.narrativeStyle === filters.narrativeStyle) &&
    (!filters.stylePack || group.stylePack === filters.stylePack) &&
    (!filters.character || group.characters.includes(filters.character)) &&
    (!filters.duration || group.duration === filters.duration)
  );
}

/** 下拉选项来自当前全部分组（不是筛选后的结果），避免筛完就选不回其它值。 */
function deliveryFilterOptions(groups: readonly DeliveryGroup[]) {
  return {
    narrativeStyles: unique(groups.map((group) => group.narrativeStyle)),
    stylePacks: unique(groups.map((group) => group.stylePack)),
    characters: unique(groups.flatMap((group) => group.characters)),
    durations: unique(groups.map((group) => group.duration)),
  };
}

/**
 * 筛选栏：四个维度各一个下拉（叙事风格、风格包、角色、时长）。
 *
 * 选项里的占位值要经过 `localizeOption` 换成文案，不能把 `UNLABELED_SENTINEL` 直接展示。
 */
function DeliveryFilters({
  filters,
  options,
  onChange,
}: {
  filters: DeliveryFilters;
  options: ReturnType<typeof deliveryFilterOptions>;
  onChange: (key: DeliveryFilterKey, value: string) => void;
}) {
  const { t } = useI18n();
  const localizeOption = (value: string) =>
    value === UNLABELED_SENTINEL ? ([value, t.deliveryUnlabeled] as const) : value;
  return (
    <section className="delivery-filter-grid gap-3" aria-label={t.deliveryFilterAria}>
      <FilterSelect
        label={t.deliveryFilterNarrativeStyle}
        value={filters.narrativeStyle}
        options={options.narrativeStyles.map(localizeOption)}
        onChange={(value) => onChange("narrativeStyle", value)}
      />
      <FilterSelect
        label={t.deliveryFilterStylePack}
        value={filters.stylePack}
        options={options.stylePacks.map(localizeOption)}
        onChange={(value) => onChange("stylePack", value)}
      />
      <FilterSelect
        label={t.deliveryFilterCharacter}
        value={filters.character}
        options={options.characters}
        onChange={(value) => onChange("character", value)}
      />
      <FilterSelect
        label={t.deliveryFilterDuration}
        value={filters.duration}
        options={options.durations}
        onChange={(value) => onChange("duration", value)}
      />
    </section>
  );
}

/**
 * 单个筛选下拉：选项可以是字符串，也可以是「值 + 展示文案」两元组；空串表示不过滤。
 *
 * 空串选项始终排在最前，与 `DeliveryFilters` 的「空值 = 不过滤」约定一致。
 */
function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly (string | readonly [string, string])[];
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <label className="space-y-1 text-12 text-fg-muted">
      <span>{label}</span>
      <select
        aria-label={label}
        className="input w-full"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{t.deliveryFilterAll}</option>
        {options.map((option) => {
          const [optionValue, optionLabel] = Array.isArray(option) ? option : [option, option];
          return (
            <option key={optionValue} value={optionValue}>
              {optionLabel}
            </option>
          );
        })}
      </select>
    </label>
  );
}

/** 一个剧集的分组卡：标题行（名称、风格包、时长、角色、状态徽标）+ 两画幅并排的格子。 */
function DeliveryEpisodeGroup({
  group,
  draft,
  locale,
  gates,
}: {
  group: DeliveryGroup;
  /** 页面级草稿装配开关。 */
  draft: boolean;
  /** 装配的内容语言（取界面语言）。 */
  locale: string;
  gates: readonly DeliveryGateView[];
}) {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const localizeOption = (value: string) =>
    value === UNLABELED_SENTINEL ? t.deliveryUnlabeled : value;
  return (
    <article className="panel delivery-control-card space-y-3 p-4" data-testid={`delivery-episode-${group.episode.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-14 font-medium text-fg">
            {group.episode.name ||
              interpolateMessage(t.deliveryEpisodeFallbackName, { episode: group.episode.episode })}
          </h3>
          <p className="mt-1 text-12 text-fg-subtle">
            {localizeOption(group.narrativeStyle)} · {localizeOption(group.stylePack)} ·{" "}
            {group.duration || t.deliveryDurationUnlabeled}
            {group.characters.length > 0 ? ` · ${group.characters.join("、")}` : ""}
          </p>
        </div>
      </div>
      {group.progress.total > 0 && (
        <div className="space-y-1.5 text-12" data-testid="delivery-progress">
          <p className="text-fg-muted tabular-nums">
            {interpolateMessage(t.deliveryTracksDelivered, {
              done: group.progress.delivered,
              total: group.progress.total,
            })}
          </p>
          {group.progress.pending.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="delivery-undelivered">
              <span className="text-fg-subtle">{t.deliveryUndeliveredTracks}</span>
              {group.progress.pending.map((track) => (
                <a
                  key={track.id}
                  className="btn-ghost btn-xs"
                  data-track-id={track.id}
                  href={`/p/${projectId}/production?${new URLSearchParams({
                    scriptEpisodeId: group.episode.id,
                    focus: `videoTrack:${track.id}`,
                  }).toString()}`}
                >
                  {interpolateMessage(t.deliveryTrackLabel, { n: track.order + 1 })}
                </a>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="delivery-aspect-grid gap-3" data-testid="delivery-aspect-pair">
        {DELIVERY_ASPECTS.map((aspect) => (
          <AssemblyCell
            key={aspect}
            projectId={projectId}
            episodeId={group.episode.id}
            aspect={aspect}
            locale={locale}
            draft={draft}
            gates={gates}
          />
        ))}
      </div>
    </article>
  );
}

/** 质检区只读；按门禁结论、画幅档案、变体证据组织。 */
function DeliveryQualityWall({
  quality,
  gateOrigins,
  episodeId,
  episodeName,
}: {
  quality: DeliveryQualityData | undefined;
  gateOrigins: Map<string, DeliveryGateOrigin | null>;
  episodeId?: string;
  episodeName?: string;
}) {
  const { t } = useI18n();
  const gates = quality?.gates ?? [];
  const episodeGates = episodeId
    ? gates.filter((gate) => gateOrigins.get(gate.id)?.episodeId === episodeId)
    : gates;
  return (
    <section
      id="delivery-quality"
      tabIndex={-1}
      className="space-y-3"
      aria-labelledby="delivery-quality-heading"
    >
      <div>
        <h2 id="delivery-quality-heading" className="text-18 font-medium text-fg-heading">
          {t.deliveryQualityTitle}
        </h2>
      </div>
      <DeliveryGatePanel
        key={episodeId ?? ""}
        gates={gates}
        episodeGates={episodeGates}
        episodeName={episodeName}
        origins={gateOrigins}
      />
      <details className="delivery-disclosure panel">
        <summary>{t.deliveryProfileTitle}</summary>
        <DeliveryProfilePanel profiles={quality?.profiles ?? []} />
      </details>
      <details className="delivery-disclosure panel">
        <summary>{t.deliveryVariantTitle}</summary>
        <DeliveryVariantPanel variants={quality?.variants ?? []} />
      </details>
    </section>
  );
}

/** 编辑项目导出的一次结果：成功时可能带未映射字段，失败时带缺件清单。 */
interface EditingProjectExportOutcome {
  ok: boolean;
  /** 字段没有映射到编辑项目时的清单（成功但仍需提醒）。 */
  unmapped?: Array<{ itemId: string; field: string }>;
  /** 缺媒体导致 422 时的清单。 */
  missing?: Array<{ itemId: string; reason: string }>;
}

/** D-017：与本应用别处一致的下载触发方式（另见 `BranchIntegrityPanel`）。 */
function downloadTextFile(filename: string, contents: string, mimeType: string) {
  const blob = new Blob([contents], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * 时间线面板：列出每条交付时间线的状态与过期/失败原因，成功的可以导出编辑项目（XML）。
 *
 * 导出结果按时间线 id 存在本地状态里，因为 422 的缺件清单也要展示——它不是异常，是正常结果。
 */
function DeliveryTimelinePanel({
  timelines,
  projectId,
}: {
  timelines: DeliveryTimelineView[];
  projectId: string;
}) {
  const { t } = useI18n();
  const [outcomes, setOutcomes] = useState<Record<string, EditingProjectExportOutcome>>({});
  const exportEditingProject = useMutation({
    mutationFn: async (timelineId: string) => {
      // 这里故意用裸 `fetch` 而不是共享的 `api()`：422「缺媒体」是正常结果而不是请求失败，
      // 响应体里的缺件清单要交给 UI，不能被 api() 折叠成一个抛出的 Error。
      const res = await fetch(
        `/api/projects/${projectId}/delivery/timelines/${timelineId}/editing-project`,
      );
      const body = (await res.json()) as {
        xml?: string;
        unmapped?: Array<{ itemId: string; field: string }>;
        filename?: string;
        missing?: Array<{ itemId: string; reason: string }>;
      };
      return { timelineId, ok: res.ok, body };
    },
    onSuccess: ({ timelineId, ok, body }) => {
      if (ok && body.xml && body.filename) {
        // 有内容和文件名才下载；缺任何一个都按失败处理，避免下载出空文件
        downloadTextFile(body.filename, body.xml, "application/xml");
        setOutcomes((current) => ({
          ...current,
          [timelineId]: { ok: true, unmapped: body.unmapped ?? [] },
        }));
      } else {
        setOutcomes((current) => ({
          ...current,
          [timelineId]: { ok: false, missing: body.missing ?? [] },
        }));
      }
    },
  });

  return (
    <section
      id="delivery-exports"
      tabIndex={-1}
      className="panel delivery-control-card delivery-export-desk space-y-3 p-4"
      aria-labelledby="delivery-timeline-heading"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 id="delivery-timeline-heading" className="text-18 font-medium text-fg-heading">
            {t.deliveryTimelineTitle}
          </h2>
          <p className="mt-1 text-12 text-fg-subtle">{t.deliveryTimelineHintPlain}</p>
        </div>
        <span className="text-12 text-fg-subtle tabular-nums">
          {interpolateMessage(t.deliveryTimelineCount, { count: timelines.length })}
        </span>
      </div>
      {timelines.length === 0 ? (
        <QualityEmpty label={t.deliveryTimelineEmpty} />
      ) : (
        <div className="space-y-2" data-testid="delivery-timeline-list">
          {timelines.map((timeline) => {
            const status = timeline.effectiveStatus ?? timeline.status;
            return (
              <article
                key={timeline.id}
                className="delivery-evidence-card p-3"
                data-testid={`delivery-timeline-${timeline.id}`}
                data-timeline-status={status}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-14 text-fg">{timeline.timelineKey}</p>
                    <p className="mt-1 text-12 text-fg-subtle">
                      {timeline.aspectRatio} · {timeline.locale} ·{" "}
                      {interpolateMessage(t.deliveryTimelineItems, {
                        count: timeline.items?.length ?? 0,
                      })}
                      {timeline.taskId
                        ? interpolateMessage(t.deliveryTimelineTaskSuffix, {
                            taskId: timeline.taskId,
                          })
                        : ""}
                    </p>
                  </div>
                  <QualityBadge status={status} />
                </div>
                {(timeline.staleReason || timeline.errorCode) && (
                  <p className="mt-2 text-12 text-status-warning-fg">
                    {timeline.staleReason
                      ? interpolateMessage(t.deliveryTimelineStaleReason, {
                          reason: timeline.staleReason,
                        })
                      : interpolateMessage(t.deliveryTimelineFailedReason, {
                          code: timeline.errorCode ?? "",
                        })}
                  </p>
                )}
                {status === "succeeded" && (
                  <div className="mt-2 space-y-1">
                    <button
                      type="button"
                      className="btn delivery-execute"
                      disabled={
                        exportEditingProject.isPending &&
                        exportEditingProject.variables === timeline.id
                      }
                      onClick={() => exportEditingProject.mutate(timeline.id)}
                    >
                      {exportEditingProject.isPending &&
                      exportEditingProject.variables === timeline.id ? (
                        <>
                          <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                          {t.deliveryEditingProjectExportPending}
                        </>
                      ) : (
                        <>
                          <Download size={15} aria-hidden="true" />
                          {t.deliveryEditingProjectExportAction}
                        </>
                      )}
                    </button>
                    {outcomes[timeline.id]?.ok &&
                      (outcomes[timeline.id]?.unmapped?.length ?? 0) > 0 && (
                        <p className="text-12 text-status-warning-fg">
                          {t.deliveryEditingProjectExportUnmapped.replace(
                            "{fields}",
                            (outcomes[timeline.id]?.unmapped ?? [])
                              .map((entry) => entry.field)
                              .join("、"),
                          )}
                        </p>
                      )}
                    {outcomes[timeline.id]?.ok === false && (
                      <p className="text-12 text-status-danger-fg">
                        {t.deliveryEditingProjectExportMissing.replace(
                          "{items}",
                          (outcomes[timeline.id]?.missing ?? [])
                            .map((entry) => entry.itemId)
                            .join("、"),
                        )}
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * 质量门面板：默认只显示一行汇总，展开后才逐条列出适用性、人工裁决与逐项检查。
 *
 * 展开内容不在折叠时渲染（而不是 CSS 隐藏），内部 id（候选 / 门禁 / 审核人）从不进入界面：
 * 理由码经 `diagnosticReasonText` 换成白话，没有词条的码也不会原样露出。
 */
function DeliveryGatePanel({
  gates: projectGates,
  episodeGates,
  episodeName,
  origins,
}: {
  gates: DeliveryGateView[];
  episodeGates: DeliveryGateView[];
  episodeName?: string;
  origins: Map<string, DeliveryGateOrigin | null>;
}) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // 展开后分页渲染：真实项目有数百条记录，一次渲染会把页面撑到十万字符
  const [visibleCount, setVisibleCount] = useState(GATE_PAGE_SIZE);
  const gates = showAll ? projectGates : episodeGates;
  const effectiveStatus = (gate: DeliveryGateView) =>
    gate.applicability === "stale" ? "stale" : gate.status;
  const count = (...statuses: DeliveryGateStatus[]) =>
    gates.filter((gate) => statuses.includes(effectiveStatus(gate))).length;
  const gateRowTitle = (origin: DeliveryGateOrigin | null, n: number) => {
    if (!origin) return interpolateMessage(t.deliveryGateRowImage, { n });
    if (origin.track === null) {
      return `${interpolateMessage(t.deliveryEpisodeFallbackName, { episode: origin.episode })} · ${t.assemblyReleaseCheck}`;
    }
    const params = { episode: origin.episode, track: origin.track };
    return origin.candidate
      ? interpolateMessage(t.deliveryGateRowTitleCandidate, {
          ...params,
          candidate: origin.candidate,
        })
      : interpolateMessage(t.deliveryGateRowTitle, params);
  };
  const reasonText = (reason: string) => (
    <GateReason reason={reason} text={diagnosticReasonText(reason, t, { locale })} />
  );
  return (
    <section className="panel delivery-control-card space-y-3 p-4" aria-labelledby="delivery-gate-heading">
      <div>
        <h3 id="delivery-gate-heading" className="text-14 font-medium text-fg">
          {t.deliveryGateTitle}
        </h3>
        <p className="mt-1 text-12 text-fg-subtle">{t.deliveryGateHintPlain}</p>
      </div>
      {episodeName && projectGates.length > episodeGates.length && (
        <label className="delivery-episode-picker text-12 text-fg-muted">
          <span>{t.selectEpisode}</span>
          <select
            className="input w-full"
            value={showAll ? "all" : "selected"}
            onChange={(event) => {
              setShowAll(event.target.value === "all");
              setVisibleCount(GATE_PAGE_SIZE);
            }}
          >
            <option value="selected">{episodeName}</option>
            <option value="all">{t.deliveryFilterAll}</option>
          </select>
        </label>
      )}
      {gates.length === 0 ? (
        <QualityEmpty label={t.deliveryGateEmpty} />
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-12 text-fg-muted tabular-nums" data-testid="delivery-gate-summary">
              {interpolateMessage(t.deliveryGateSummary, {
                passed: count("pass"),
                manual: count("manual"),
                unchecked: count("unchecked", "pending"),
                issues: count("fail", "stale"),
              })}
            </p>
            <button
              type="button"
              className="btn-ghost btn-xs"
              aria-expanded={expanded}
              aria-controls="delivery-gate-list"
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? t.deliveryGateCollapse : t.deliveryGateExpand}
            </button>
          </div>
          {expanded && (
            <div className="space-y-2" id="delivery-gate-list" data-testid="delivery-gate-list">
              {gates.slice(0, visibleCount).map((gate, index) => (
                <article
                  key={gate.id}
                  className="delivery-evidence-card p-3"
                  data-gate-status={effectiveStatus(gate)}
                  data-testid={`delivery-gate-${index + 1}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-12 text-fg-muted">
                      {gateRowTitle(origins.get(gate.id) ?? null, index + 1)}
                    </p>
                    <QualityBadge
                      status={effectiveStatus(gate)}
                      label={diagnosticGateStatusText(effectiveStatus(gate), t)}
                    />
                  </div>
                  <p className="mt-1 text-12 text-fg-subtle">
                    {gate.applicability === "current"
                      ? t.deliveryGateCurrent
                      : gate.applicability === "stale"
                        ? t.deliveryGateStale
                        : gate.applicability === "legacy_unchecked"
                          ? t.deliveryGateLegacyUnchecked
                          : t.deliveryGateUnchecked}
                  </p>
                  {gate.manualDecision && (
                    <p className="mt-2 text-12 text-fg">
                      {t.deliveryGateManualDecisionLead}{" "}
                      {gate.manualDecision.reason
                        ? reasonText(gate.manualDecision.reason)
                        : t.deliveryGateNoReason}
                    </p>
                  )}
                  {gate.checks && gate.checks.length > 0 && (
                    <ul className="mt-2 space-y-1 text-12 text-fg-subtle">
                      {gate.checks.map((check) => (
                        <li key={check.id}>
                          {diagnosticGateStatusText(check.status, t)}
                          {check.detail ? <> · {reasonText(check.detail)}</> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              ))}
              {gates.length > visibleCount && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => setVisibleCount((count) => count + GATE_PAGE_SIZE)}
                >
                  {interpolateMessage(t.deliveryGateShowMore, {
                    count: gates.length - visibleCount,
                  })}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** 门禁证据每页条数。 */
const GATE_PAGE_SIZE = 20;

/**
 * 一条门禁理由：已登记的码显示白话；没有词条的（库里存的自由文本或未登记码）只显示通用说明，
 * 原文收进默认折叠的「原文」，展开后才渲染，zh / ja 正文里就不会夹英文。
 */
function GateReason({ reason, text }: { reason: string; text: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (text !== reason) return <>{text}</>;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>{t.deliveryGateReasonRecorded}</span>
      <button
        type="button"
        className="btn-ghost btn-xs"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {t.deliveryGateOriginalText}
      </button>
      {open && <span className="break-words text-fg-muted">{reason}</span>}
    </span>
  );
}

/** 画幅档案面板：分辨率、生成方式与安全区；安全区按 0–1 存储，展示时四舍五入成百分比。 */
function DeliveryProfilePanel({ profiles }: { profiles: DeliveryProfileView[] }) {
  const { t } = useI18n();
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-profile-heading">
      <div>
        <h3 id="delivery-profile-heading" className="text-14 font-medium text-fg">
          {t.deliveryProfileTitle}
        </h3>
        <p className="mt-1 text-12 text-fg-subtle">{t.deliveryProfileHintPlain}</p>
      </div>
      {profiles.length === 0 ? (
        <QualityEmpty label={t.deliveryProfileEmpty} />
      ) : (
        <div className="delivery-profile-grid gap-2" data-testid="delivery-profile-list">
          {profiles.map((profile) => (
            <article
              key={profile.id}
              className="rounded-lg border border-line/70 p-3"
              data-testid={`delivery-profile-${profile.id}`}
            >
              <p className="text-14 text-fg">{profile.id}</p>
              <p className="mt-1 text-12 text-fg-subtle tabular-nums">
                {profile.aspectRatio} · {profile.resolution.width}×{profile.resolution.height}
              </p>
              <p className="mt-1 text-12 text-fg-muted">
                {profile.mode === "master_reframe"
                  ? t.deliveryProfileMasterReframe
                  : t.deliveryProfileNative}
              </p>
              {profile.safeArea && (
                <p className="mt-1 text-12 text-fg-subtle">
                  {interpolateMessage(t.deliveryProfileSafeArea, {
                    left: Math.round(profile.safeArea.left * 100),
                    top: Math.round(profile.safeArea.top * 100),
                  })}
                </p>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * 变体组面板：每组一张表，逐成员显示角色（胜出/基线/重生成/候选）、取值、画幅语言、门禁与状态。
 *
 * 门禁与状态的文案走 `deliveryQualityStatus_*` 动态 key，字典里没登记的状态码原样显示；表格自己
 * 横向滚动，最小宽度 620px。
 */
function DeliveryVariantPanel({ variants }: { variants: DeliveryVariantGroupView[] }) {
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-variant-heading">
      <div>
        <h3 id="delivery-variant-heading" className="text-14 font-medium text-fg">
          {t.deliveryVariantTitle}
        </h3>
        <p className="mt-1 text-12 text-fg-subtle">{t.deliveryVariantHint}</p>
      </div>
      {variants.length === 0 ? (
        <QualityEmpty label={t.deliveryVariantEmpty} />
      ) : (
        <div className="space-y-3" data-testid="delivery-variant-list">
          {variants.map((variant) => (
            <article
              key={variant.id}
              className="rounded-lg border border-line/70 p-3"
              data-testid={`delivery-variant-${variant.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p id={`delivery-variant-label-${variant.id}`} className="text-14 text-fg">
                    {variant.groupKey}
                  </p>
                  <p className="mt-1 text-12 text-fg-subtle">
                    {interpolateMessage(t.deliveryVariantAxis, { axis: variant.axis })}
                  </p>
                </div>
                <QualityBadge status={variant.status} />
              </div>
              <section
                className="delivery-table-scroll mt-3"
                aria-labelledby={`delivery-variant-heading delivery-variant-label-${variant.id}`}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the wide table.
                tabIndex={0}
              >
                <table className="w-full min-w-[620px] text-left text-12 text-fg-muted tabular-nums">
                  <thead className="text-fg-subtle">
                    <tr>
                      <th className="pb-2 pr-3">{t.deliveryVariantColMember}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColCandidate}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColAspectLocale}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColGate}</th>
                      <th className="pb-2 pr-3">{t.status}</th>
                      <th className="pb-2">{t.deliveryVariantColOutcome}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(variant.members ?? []).map((member) => (
                      <tr key={member.id} className="border-t border-line/50">
                        <td className="py-2 pr-3">
                          {member.isWinner
                            ? t.deliveryVariantPromoted
                            : member.isBaseline
                              ? t.deliveryVariantBaseline
                              : member.supersedesMemberId
                                ? t.deliveryVariantRegenerated
                                : t.deliveryVariantCandidate}
                        </td>
                        <td className="py-2 pr-3">{member.axisValue}</td>
                        <td className="py-2 pr-3">
                          {member.aspectRatio}/{member.locale}
                        </td>
                        <td className="py-2 pr-3">
                          {member.gateStatus
                            ? (tLabels[`deliveryQualityStatus_${member.gateStatus}`] ??
                              member.gateStatus)
                            : t.deliveryQualityStatus_unchecked}
                        </td>
                        <td className="py-2 pr-3">
                          {tLabels[`deliveryQualityStatus_${member.status}`] ?? member.status}
                        </td>
                        <td className="py-2">{formatOutcome(member.outcome, member.tags, t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
              {variant.winnerMemberId ? (
                <p className="mt-2 text-12 text-status-success-fg">
                  {interpolateMessage(t.deliveryVariantWinner, {
                    reviewer: variant.winnerReviewer || t.deliveryGateNoReviewer,
                    reason: variant.winnerReason || t.deliveryGateNoReason,
                  })}
                </p>
              ) : (
                <p className="mt-2 text-12 text-fg-subtle">{t.deliveryVariantNoWinner}</p>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/** 质量墙里的空态：虚线框中性提示，不用插图（这几块是技术信息区，不是创作引导）。 */
function QualityEmpty({ label }: { label: string }) {
  return (
    <p className="delivery-evidence-empty p-3 text-12">
      {label}
    </p>
  );
}

/**
 * 质量门/变体状态徽标：把状态码归到登记的五态配色上。
 *
 * §2.4 / D-006：`succeeded`、`passed` 算成功，`running`、`pending` 算进行中，`failed`、`blocked` 算
 * 失败，`awaiting`、`stale` 是等待色；没登记的状态码回落到中性色。
 */
function QualityBadge({ status, label }: { status: string; label?: string }) {
  const { t } = useI18n();
  const tone: Record<string, string> = {
    succeeded: "border-status-success-border bg-status-success-soft text-status-success-fg",
    passed: "border-status-success-border bg-status-success-soft text-status-success-fg",
    running: "border-status-running-border bg-status-running-soft text-status-running-fg",
    pending: "border-status-running-border bg-status-running-soft text-status-running-fg",
    awaiting: "border-status-awaiting-border bg-status-awaiting-soft text-status-awaiting-fg",
    stale: "border-status-awaiting-border bg-status-awaiting-soft text-status-awaiting-fg",
    failed: "border-status-danger-border bg-status-danger-soft text-status-danger-fg",
    blocked: "border-status-danger-border bg-status-danger-soft text-status-danger-fg",
  };
  return (
    <span
      className={`chip border ${tone[status] ?? "border-line bg-chip text-fg-muted"}`}
      data-quality-status={status}
    >
      {label ?? qualityStatusLabel(status, t)}
    </span>
  );
}

/** 状态文案：优先取字典里 `deliveryQualityStatus_<status>`，没登记就原样显示状态码。 */
function qualityStatusLabel(status: string, t: Dict): string {
  return (t as Record<string, string>)[`deliveryQualityStatus_${status}`] ?? status;
}

/**
 * 变体成员的结果摘要：优先用 `outcome`，为空时退回 `tags`，两者都没有就显示「未记录」。
 *
 * 键值对用「 · 」连接，键是服务端字段名，不做翻译（技术信息区）。
 */
function formatOutcome(
  outcome: Record<string, unknown> | null | undefined,
  tags: Record<string, unknown> | undefined,
  t: Dict,
): string {
  const source = outcome ?? tags;
  if (!source || Object.keys(source).length === 0) return t.deliveryOutcomeUnrecorded;
  return Object.entries(source)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(" · ");
}

/** 片段简介（`structured.clipBrief`）；不是对象（缺失、数组、字符串）时返回空对象。 */
function readClipBrief(episode: DeliveryEpisode): Record<string, unknown> {
  const structured = episode.structured;
  const brief = structured?.clipBrief;
  return brief && typeof brief === "object" && !Array.isArray(brief)
    ? (brief as Record<string, unknown>)
    : {};
}

/**
 * 简介要求的交付画幅。
 *
 * 简介里写的画幅先过滤到交付支持的两档；过滤后为空（没写、写的是别的比例）时退回
 * `DELIVERY_ASPECTS`，即两种画幅都算必需——宁可多要求一格，也不要因为简介不规范而把缺片判成完成；
 * 但项目原生画幅已知时只要求原生画幅（另一画幅由项目设置决定不会生成）。
 */
function readRequiredAspects(
  brief: Record<string, unknown>,
  nativeAspect: DeliveryAspect | null,
): DeliveryAspect[] {
  const aspects = readStrings(brief.aspects).filter((aspect): aspect is DeliveryAspect =>
    DELIVERY_ASPECTS.includes(aspect as DeliveryAspect),
  );
  if (aspects.length > 0) return aspects;
  return nativeAspect ? [nativeAspect] : [...DELIVERY_ASPECTS];
}

/** 取字符串并 trim；非字符串一律当空串（用于可选的结构化字段）。 */
function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 取字符串数组：逐项 trim，丢掉空项；非数组返回空数组。 */
function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(readString).filter(Boolean) : [];
}

/**
 * 时长展示：数字与字符串都接受，统一补 `s` 后缀，已带后缀的不重复加。
 *
 * 单位是秒，来源是片段简介的 `durationTier`／`durationSec`，没有再退回 track 的 `durationSec`。
 */
function formatDuration(value: unknown): string {
  const duration =
    typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  return duration ? (duration.endsWith("s") ? duration : `${duration}s`) : "";
}

/** 画幅归一：只有交付支持的两档返回原值，其余（含 `null`）返回 `null`，调用方据此跳过。 */
function normalizeAspect(value: string | null): DeliveryAspect | null {
  return DELIVERY_ASPECTS.includes(value as DeliveryAspect) ? (value as DeliveryAspect) : null;
}

/** 去重并丢掉空串，保持首次出现的顺序（筛选下拉的选项顺序因此稳定）。 */
function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

/**
 * 交付页的整页状态壳：加载、无权限、出错、空页共用一套标题 + 面板结构，差别只在有没有
 * `children`（加载指示器）与 `action`（重试按钮）。
 */
function DeliveryStatePanel({
  title,
  message,
  children,
  action,
}: {
  title: string;
  message?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="delivery-workbench">
      <PageToolbar title={title} bleed />
      <div className="panel space-y-3 p-5" data-testid="delivery-state">
        {children}
        {message && <p className="text-14 text-fg-muted">{message}</p>}
        {action}
      </div>
    </div>
  );
}

/**
 * 判断错误是不是权限问题。
 *
 * `api()` 会把 HTTP 状态转成稳定 code 放在 `Error.message` 里，这里按小写全等比对几个已知写法；
 * 命中就说明重试没用，页面改给权限文案而不是重试按钮。
 */
function isPermissionDenied(error: unknown): boolean {
  const code = error instanceof Error ? error.message.toLowerCase() : "";
  return [
    "forbidden",
    "permission_denied",
    "unauthorized",
    "request_failed_401",
    "request_failed_403",
  ].some((marker) => code === marker);
}
