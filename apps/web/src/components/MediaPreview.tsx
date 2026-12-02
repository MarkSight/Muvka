"use client";

/**
 * 全站统一的图片/视频/音频预览件：按项目比例出画框，没媒体或加载失败时给占位或失败提示。
 *
 * UI owner：画框几何、占位/失败/生成中三态与 §7.6 叠加层；渲染决策不在这里，归
 * `mediaFailureView.ts`（本组件是它的唯一调用方），叠加层与控件条的 token 见
 * `docs/design-rules/DESIGN.md` §7.3～§7.8。
 * 数据通道：`src` 是项目内路径或已受权 URL，经 `resolveMediaSrc` 拼成 `/api/projects/{projectId}/media?path=`
 * 取用；项目比例另有查询键 `["project", projectId]`（`useProjectRatio`）。本组件不写数据、不缓存内容。
 * 渲染状态：媒体、占位（未生成/排队/生成中，生成中带呼吸点与进度条）、失败（失败提示，且不挂载任何
 * 媒体元素）、音频的播放器/状态行。
 * 响应式：画框按项目比例或 `square` 视口铺满容器宽度，无断点分支。
 * 动画：生成中的状态点用 `animate-pulse`；`globals.css` 的 `prefers-reduced-motion` 块未覆盖它，
 * 减少动态偏好下仍会呼吸；纯装饰，不影响功能。
 * 不变量：被 `apps/web/src/components/mediaFailureView.test.ts` 按源码文本扫描——必须保留渲染决策的
 * 导入与调用、媒体 URL 判空一行，以及失败提示的两处 `data-testid`（测试数的是这个字面量出现 2 次，
 * 注释里不要再写它）。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMediaSound } from "@/lib/mediaSound/provider";
import { formatDuration } from "@muvka/shared/mediaFormat";
import { DEFAULT_VIDEO_RATIO } from "@muvka/shared/projectOptions";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Film,
  Image as ImageIcon,
  Maximize2,
  Music,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { StateChip } from "./StateChip";
import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView";
import {
  GLOBAL_VIDEO_PLAYBACK_GROUP,
  pauseOtherPlaybackMembers,
  registerPlaybackMember,
} from "./mediaPlaybackGroup";
import { previewAspect } from "./mediaPreviewLayout";
import { useCompatPreview } from "./useCompatPreview";

/** 预览的媒体类型。音频没有画面，只渲染播放器或状态行。 */
export type MediaKind = "image" | "video" | "audio";

/**
 * §7.3 画框档位。纯展示：只决定圆角与 §7.6 叠加层的密度，不改比例、`fit` 或任何行为——
 * `MediaPreview` 仍是画框的唯一 owner（2026-09-22 契约第 2 条）。
 *
 * - `micro`   F0  4px（`media-thumb-micro`）——不叠加任何东西
 * - `compact` F1  8px——只留右上状态与左下时长
 * - `card`    F2  8px——完整叠加（默认档）
 * - `stage`   F3  12px——完整叠加，另有可见的控制条
 */
export type MediaFrameTier = "micro" | "compact" | "card" | "stage";

/** §7.3 圆角：按登记形状/三档规矩取类名（§5.1）。 */
const FRAME_RADIUS_CLASS: Record<MediaFrameTier, string> = {
  micro: "rounded-keycap",
  compact: "rounded-lg",
  card: "rounded-lg",
  stage: "rounded-xl",
};

/** 默认档保持既有渲染：8px 内圆角 + 完整叠加。 */
const DEFAULT_FRAME: MediaFrameTier = "card";

/**
 * 读项目统一的画幅比例。
 *
 * 查 `["project", projectId]`（GET `/api/projects/{projectId}`）取 `project.videoRatio`；
 * 读不到或为空时用 `DEFAULT_VIDEO_RATIO`。同一项目的所有预览共用它，栅格才整齐。
 * 复用 React Query 缓存，不会每个预览各发一次请求。
 */
export function useProjectRatio(projectId: string): string {
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { videoRatio: string } }>(`/api/projects/${projectId}`),
  });
  return project.data?.project.videoRatio || DEFAULT_VIDEO_RATIO;
}

/** 把 `"16:9"` 转成 CSS `aspect-ratio` 用的数值字符串；非法比例退回默认画幅的比值。 */
function aspectRatio(ratio: string): string {
  return String(previewAspect(ratio, previewAspect(DEFAULT_VIDEO_RATIO)));
}

/**
 * 把逻辑媒体地址解析成可用于 `src` 的 URL。
 *
 * 远端/`data:`/`blob:` 地址原样返回（已在别处受权或本就内联）；其余按项目内路径拼成
 * `/api/projects/{projectId}/media?path=`，鉴权与路径校验都在该路由里做。
 * `src` 为空返回 `null`——表示没有可用媒体，调用方据此显示占位而不是发请求。
 */
export function resolveMediaSrc(projectId: string, src: string | null | undefined): string | null {
  if (!src) return null;
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  return `/api/projects/${projectId}/media?path=${encodeURIComponent(src)}`;
}
/** 组件内部用的短名；对外仍导出 `resolveMediaSrc`。 */
const resolveSrc = resolveMediaSrc;

/**
 * 给重试加一个查询参数，绕开浏览器对该 URL 的失败缓存。
 *
 * `retryKey === 0`（首次加载）原样返回；非 `/api/` 开头的地址也原样返回——失败重试只针对本站媒体路由，
 * 远端与内联地址不需要改参数，改了也可能被对方拒绝。
 */
function urlWithRetryToken(url: string, retryKey: number): string {
  if (retryKey === 0) return url;
  if (!url.startsWith("/api/")) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}retry=${retryKey}`;
}

/** 单个媒体地址自动重试的上限；超过后停在失败占位，不再排重试定时器。 */
const MAX_MEDIA_LOAD_RETRIES = 3;

/**
 * 统一图片/视频/音频预览，没媒体时按项目比例显示带状态标签的占位。
 *
 * 失败过的生成刻意不显示画面（D-002）：`state === "failed"` 时只渲染失败提示，不挂载媒体元素，
 * 上一轮留下的旧文件或从邻近对象借来的替身帧都不会被误认成这次的结果。
 *
 * F-016 有两个可选开关，给受权限约束的调用方（创作时间线）用：
 * `authorizedSrc` 直接使用已受权的站点 URL（如 `/api/media-versions/[id]`），不按项目路径再解析，
 * 私有范围的候选因此不需要 projectId；`playbackGroup` 约束组内单例播放，起播会暂停同组其它成员，
 * 默认是全站组（2026-09-24 起全站同时最多一个视频在播），传更窄的组 id 可把协调范围收到单个界面。
 */
export function MediaPreview({
  projectId,
  src,
  kind,
  ratio,
  state,
  alt,
  className = "",
  fit = "contain",
  viewport = "ratio",
  onClick,
  onNaturalSize,
  authorizedSrc = false,
  playbackGroup = GLOBAL_VIDEO_PLAYBACK_GROUP,
  frame = DEFAULT_FRAME,
  duration,
  selected = false,
  ratioLabel,
  onRetry,
}: {
  projectId?: string;
  /** 项目内路径或受权 URL；为空表示没有媒体。 */
  src: string | null | undefined;
  kind: MediaKind;
  /** 目标比例（`"16:9"` 形式），决定画框与叠加层显示的比例文案。 */
  ratio: string;
  /** 生成状态；`failed` 走失败提示，其余未成片状态走占位。 */
  state?: string;
  alt?: string;
  className?: string;
  /**
   * 媒体在项目比例画框里的填充方式。`cover` 放大裁切、铺满画框不留空边；
   * `contain`（默认）完整显示，可能留黑边。
   */
  fit?: "contain" | "cover";
  /** `square` 用 1:1 视口，供对比条与密集表格行；`ratio` 用项目比例。 */
  viewport?: "ratio" | "square";
  /** 图片上设置后缩略图可点（如打开灯箱）。 */
  onClick?: () => void;
  /**
   * 元数据可用后上报媒体的原始像素尺寸（图片 `onLoad`、视频 `loadedmetadata`）；音频不回调。
   * 每个已解析的 `src` 最多回调一次，换 `src` 会重置。可选且纯增量：不传时对既有调用方毫无影响。
   */
  onNaturalSize?: (width: number, height: number) => void;
  /** `src` 已是受权站点 URL（经 owner 校验的媒体入口），原样使用，不按项目相对路径解析。 */
  authorizedSrc?: boolean;
  /** 单例播放组：挂载期间加入该组，起播会暂停同组其它成员；默认全站组。 */
  playbackGroup?: string;
  /** §7.3 展示档位。纯视觉增量：只定画框圆角（4/8/8/12）与 §7.6 叠加密度。 */
  frame?: MediaFrameTier;
  /** 已知媒体时长，单位秒；渲染成 §7.6 左下角 `m:ss` 胶囊。省略时从 `<video>` 元数据取。 */
  duration?: number | null;
  /** 画 §7.6 右上角选中勾（F1～F4）。 */
  selected?: boolean;
  /**
   * 覆盖左上角比例角标的文案（如「设定图 16:9」）；省略时显示 `ratio`。
   * 只改角标文字，不影响画框比例与布局；资产卡用它避免角标露出实测像素比 `1280:720`。
   */
  ratioLabel?: string;
  /** §7.8 的「重试」入口参数。当前实现没有渲染任何重试控件，传入不会有效果。 */
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  /** 当前 URL 加载失败；换 URL 时由下面的 effect 重置。 */
  const [failed, setFailed] = useState(false);
  /** 自动重试次数，参与缓存破坏参数；换 URL 时归零。 */
  const [retryKey, setRetryKey] = useState(0);
  // §7.6 左下时长胶囊：显式的 `duration` prop 优先，没有才用 `<video>` 自己的元数据；
  // 音频与图片两者都没有，因此不画胶囊。
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  // 图片尚未解码完成：此时画框背后是黑色 letterbox 底，用骨架占位而不是一块纯黑；换 URL 时重置。
  const [imageLoaded, setImageLoaded] = useState(false);
  const url = authorizedSrc ? (src ?? null) : projectId ? resolveSrc(projectId, src) : null;
  const compat = useCompatPreview({ url, state });
  /** 已上报过尺寸的 URL，保证每个 URL 只上报一次。 */
  const naturalSizeReportedForUrlRef = useRef<string | null>(null);
  // 换媒体地址就清掉失败标记、重试计数与尺寸上报记录；依赖只列 url，重试计数变化不该重置这些。
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset load failure when the resolved media URL changes
  useEffect(() => {
    setFailed(false);
    setRetryKey(0);
    setImageLoaded(false);
    naturalSizeReportedForUrlRef.current = null;
  }, [url]);
  // 加载失败的自动重试：已知失败的生成不重试（`shouldRetryMediaLoad` 挡掉），没有媒体也不重试。
  // 延迟视频 1200ms、其它 1800ms（取值依据未见文档记录）；每次失败最多排一个定时器，卸载或重试后清理。
  // 重试上限 `MAX_MEDIA_LOAD_RETRIES` 次（`retryKey` 本身就是已重试计数，换 URL 时归零），超限后
  // 停在失败占位不再排定时器，避免源持续 404 时无限打媒体路由。
  useEffect(() => {
    if (!shouldRetryMediaLoad({ state, hasSrc: !!url, loadFailed: failed })) return;
    if (retryKey >= MAX_MEDIA_LOAD_RETRIES) return;
    const retryDelayMs = kind === "video" ? 1200 : 1800;
    const timer = window.setTimeout(() => {
      setRetryKey((value) => value + 1);
      setFailed(false);
    }, retryDelayMs);
    return () => clearTimeout(timer);
  }, [failed, kind, retryKey, state, url]);

  // 图片在自动重试耗尽后请求兼容预览（D-1118）
  useEffect(() => {
    if (kind === "image" && failed && retryKey >= MAX_MEDIA_LOAD_RETRIES) {
      if (url?.startsWith("/api/") && state !== "failed" && compat.status === "idle") {
        compat.requestCompat();
      }
    }
  }, [kind, failed, retryKey, url, state, compat]);

  const mediaUrl =
    compat.isCompat && compat.compatUrl
      ? compat.compatUrl
      : url
        ? urlWithRetryToken(url, retryKey)
        : null;
  const renderMode = resolveMediaRenderMode({ state, hasSrc: !!mediaUrl, loadFailed: failed });
  const ok = renderMode === "media" && mediaUrl;
  const handleLoad = () => setFailed(false);
  const handleError = (mediaError?: MediaError | null) => {
    const isDecodeOrUnsupported = mediaError && (mediaError.code === 3 || mediaError.code === 4);
    if (isDecodeOrUnsupported && url?.startsWith("/api/") && state !== "failed") {
      compat.requestCompat();
      return;
    }
    setFailed(true);
  };
  /** 上报原始尺寸；无回调、尺寸非正、或该 URL 已上报过时都不发。 */
  const reportNaturalSize = (width: number, height: number) => {
    if (!onNaturalSize || !url) return;
    if (!(width > 0) || !(height > 0)) return;
    if (naturalSizeReportedForUrlRef.current === url) return;
    naturalSizeReportedForUrlRef.current = url;
    onNaturalSize(width, height);
  };

  // 占位标签：加载失败或状态失败都说「失败」；生成中/排队显示对应状态文案；其余（含未生成）说「未生成」。
  const stateLabel =
    failed || state === "failed"
      ? t.state_failed
      : state === "generating" || state === "queued"
        ? (t as Record<string, string>)[`state_${state}`]
        : t.notGenerated;
  const failureLabel = t.mediaGenerationFailed;
  // §7.8「生成中」：底部那条进度是固定宽的一条运行色（不做百分比动画），调用方给了时长才再补一行时长文本。
  const isGenerating = !failed && state === "generating";
  const durationSeconds = duration ?? mediaDuration;
  // 时长要有限且非负才显示，避免 NaN/负数渲染成乱码。
  const durationLabel =
    durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds >= 0
      ? formatDuration(durationSeconds)
      : null;
  const stale = state === "stale";

  // 音频没有画面，单独一条路径：失败提示、原生播放器或一行状态占位。
  if (kind === "audio") {
    if (renderMode === "failure") {
      return (
        <div
          data-testid="media-failure-notice"
          className={`flex items-center gap-2 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg ${className}`}
        >
          <AlertTriangle size={14} aria-hidden="true" />
          {failureLabel}
        </div>
      );
    }
    return ok ? (
      // biome-ignore lint/a11y/useMediaCaption: user-generated audio has no captions
      <audio
        controls
        src={mediaUrl}
        className={`w-full ${className}`}
        onCanPlay={handleLoad}
        onError={(event) => handleError(event.currentTarget.error)}
      />
    ) : (
      <div
        className={`flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-12 text-fg-subtle ${className}`}
      >
        <Music size={14} aria-hidden="true" />
        {stateLabel}
      </div>
    );
  }

  // 写成完整的字面类名，Tailwind 的内容扫描才能同时保留两个（不能用 `object-${fit}` 拼接）。
  const fitClass = fit === "cover" ? "object-cover" : "object-contain";

  const Icon = kind === "video" ? Film : ImageIcon;
  // §7.6 叠加密度：F0 不叠加；F1 只留状态与时长；F2/F3 全套。占位与失败不是「画面上的媒体」，也不叠加。
  const overlayTier: "none" | "compact" | "full" =
    frame === "micro" || !ok ? "none" : frame === "compact" ? "compact" : "full";
  // 控制条贴下沿整条渲染，显示时左下时长胶囊必须让位，否则胶囊会正好压住播放/静音键（2026-10-06）。
  // 不按 §7.6「仅 F2/F3」收窄档位：compact 候选卡的控制条播放键是唯一可访问播放入口
  // （CreationTimeline 契约）；时长信息改为并进控制条尾端（§7.7 的 F3 模型推广到所有控制条档位）。
  const controlBarVisible = kind === "video" && !onClick;
  return (
    <div
      data-media-frame={frame}
      className={`relative overflow-hidden border border-line bg-letterbox ${FRAME_RADIUS_CLASS[frame]} ${className}`}
      style={{ aspectRatio: viewport === "square" ? "1" : aspectRatio(ratio) }}
    >
      {compat.status === "queued" ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-panel text-fg">
          <StateChip state="running" showSpinner />
          <span className="select-none px-1 text-center text-11 text-fg-muted">
            {t.compatPreviewPreparing}
          </span>
        </div>
      ) : ok ? (
        kind === "video" ? (
          <VideoPreview
            src={mediaUrl}
            fitClass={fitClass}
            onClick={onClick}
            onReady={handleLoad}
            onError={handleError}
            onNaturalSize={reportNaturalSize}
            onDuration={setMediaDuration}
            playbackGroup={playbackGroup}
            showControlBar={controlBarVisible}
            totalSeconds={durationSeconds}
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <>
            {!imageLoaded && (
              <span
                data-testid="media-skeleton"
                aria-hidden="true"
                className="skeleton absolute inset-0"
              />
            )}
            <img
              ref={(element) => {
                // 缓存命中时 `load` 可能早于 React 挂上监听，这里补一次已完成判断，避免骨架卡住。
                if (element?.complete && element.naturalWidth > 0) setImageLoaded(true);
              }}
              src={mediaUrl}
              alt={alt ?? ""}
              // 栅格（资产、制作、画布）可能有几十张大图。懒加载 + 异步解码，避免屏幕外的缩略图
              // 一起下载并在主线程排队解码。
              loading="lazy"
              decoding="async"
              className={`absolute inset-0 h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : ""}`}
              onLoad={(event) => {
                handleLoad();
                setImageLoaded(true);
                reportNaturalSize(
                  event.currentTarget.naturalWidth,
                  event.currentTarget.naturalHeight,
                );
              }}
              onError={() => handleError()}
            />
            {onClick && (
              <button
                type="button"
                className="media-preview-open absolute inset-0 cursor-zoom-in rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                aria-label={`${t.previewLabel}: ${alt ?? ""}`}
                onClick={onClick}
              />
            )}
          </>
        )
      ) : renderMode === "failure" ? (
        // 这里刻意不挂 `<img>`/`<video>`：失败过的生成只给提示，既不发请求，也不会在徽标后面
        // 露出一个会被误读的画面（D-002 / §7.8）。
        <div
          data-testid="media-failure-notice"
          className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-status-danger-soft text-status-danger-fg"
        >
          <AlertTriangle size={20} aria-hidden="true" />
          <span className="select-none px-1 text-center text-11">{failureLabel}</span>
        </div>
      ) : (
        // §7.8 未生成 / 排队 / 生成中：共用一个盒子，都是 20px 图标 + 11px 文案，
        // 状态切换不会改变画框尺寸。
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-fg-subtle">
          {isGenerating ? (
            <span
              data-state-icon="running"
              className="h-2 w-2 animate-pulse rounded-full bg-status-running"
              aria-hidden="true"
            />
          ) : (
            <Icon size={20} aria-hidden="true" />
          )}
          <span className="select-none px-1 text-center text-11">{stateLabel}</span>
          {isGenerating && (
            <span className="text-11 tabular-nums text-fg-subtle">{durationLabel}</span>
          )}
        </div>
      )}

      {isGenerating && (
        // §7.8 生成中：画框下沿一条 2px 的运行色进度条。
        <span
          aria-hidden="true"
          data-progress="generating"
          className="absolute inset-x-0 bottom-0 h-0.5 bg-status-running"
        />
      )}

      {overlayTier !== "none" && (
        <FrameOverlays
          kind={kind}
          ratio={ratioLabel ?? ratio}
          tier={overlayTier}
          // 控制条渲染时占据画框下沿整条，左下时长胶囊让位；时长改由控制条尾端显示（§7.7）。
          durationLabel={controlBarVisible ? null : durationLabel}
          selected={selected}
          stale={stale}
          onZoom={onClick}
          labels={{ preview: t.previewLabel, expired: t.state_expired }}
        />
      )}

      {compat.isCompat && (
        <span
          data-testid="compat-preview-badge"
          className="pointer-events-none absolute left-1.5 bottom-1.5 z-10 flex h-5 select-none items-center gap-1 rounded-full px-1.5 text-10 font-semibold backdrop-blur-sm"
          style={{
            color: "rgb(var(--mal-media-overlay-fg))",
            background: "var(--mal-media-scrim)",
          }}
        >
          {t.compatPreviewBadge}
        </span>
      )}
    </div>
  );
}

/**
 * 视频元素与 §7.7 控制条。
 *
 * 挂载期间把自己注册进单例播放组（卸载时注销），起播暂停同组其它成员；原生控件或键盘触发的播放
 * 绕过本组件的开关，所以 `onPlay` 里也要再暂停一次同组成员。
 * 静音是站点级开关（`useMediaSound`），不是每个播放器各存一份：取消静音会让当前与之后的所有视频
 * 一起出声。
 */
function VideoPreview({
  src,
  fitClass,
  onClick,
  onReady,
  onError,
  onNaturalSize,
  onDuration,
  playbackGroup,
  showControlBar,
  totalSeconds,
}: {
  src: string;
  fitClass: string;
  onClick?: () => void;
  onReady: () => void;
  onError: (mediaError?: MediaError | null) => void;
  onNaturalSize?: (width: number, height: number) => void;
  /** 元素自身时长，回调给上层的 §7.6 左下时长胶囊。 */
  onDuration?: (seconds: number) => void;
  playbackGroup?: string;
  /** §7.6：控制条只在无点击放大的视频上渲染（由父组件判定）。 */
  showControlBar: boolean;
  /** 已知总时长（秒，`duration` prop 或元素元数据）；控制条尾端的时间标签依赖它。 */
  totalSeconds: number | null;
}) {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  /** 播放进度百分比（0～100），只用于控制条。 */
  const [progress, setProgress] = useState(0);
  /** 当前播放时间（秒），§7.7 F3 控制条的时间标签用。 */
  const [currentSeconds, setCurrentSeconds] = useState(0);
  // 2026-09-25：静音是站点级开关（`useMediaSound`），不是每个播放器的局部状态——
  // 取消静音会让当前与之后的所有视频一起出声，而不是只放开这一个。
  const { muted, setMuted } = useMediaSound();

  // F-016 单例播放：挂载期间加入播放组。注册表只负责协调元素，真正暂停同组成员在 `pauseSiblings`
  // 里做，本组件的开关与原生/键盘播放事件都会调它。清理函数在卸载或换组时注销，避免元素泄漏。
  useEffect(() => {
    const video = videoRef.current;
    if (!playbackGroup || !video) return;
    return registerPlaybackMember(playbackGroup, video);
  }, [playbackGroup]);

  /** 暂停同组其它成员；没有组或元素时不动。 */
  const pauseSiblings = () => {
    const video = videoRef.current;
    if (!playbackGroup || !video) return;
    pauseOtherPlaybackMembers(playbackGroup, video);
  };

  /** 按当前时间重算进度；时长未知或非正时归零，免得进度算出 NaN。 */
  const syncProgress = () => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      setProgress(0);
      return;
    }
    setCurrentSeconds(video.currentTime);
    setProgress((video.currentTime / video.duration) * 100);
  };

  /**
   * 播放/暂停切换。
   *
   * 起播前先暂停同组成员；`play()` 可能被浏览器自动播放策略拒绝，这里吞掉 rejection——
   * 播放状态由元素事件（`onPlay`/`onPause`）维持，不靠 Promise 结果。
   */
  const togglePlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      pauseSiblings();
      void video
        .play()
        .then(() => setPlaying(true))
        .catch(() => undefined);
    } else {
      video.pause();
      setPlaying(false);
    }
  };

  /** 按百分比跳转；时长未知或非正时不动（此时进度条本身也无意义）。 */
  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    video.currentTime = (value / 100) * video.duration;
    setProgress(value);
  };

  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: generated video has no captions */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: preview click is a thumbnail/lightbox shortcut */}
      <video
        ref={videoRef}
        src={src}
        preload="metadata"
        playsInline
        muted={muted}
        className={`h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : "cursor-pointer"}`}
        onError={(event) => onError(event.currentTarget.error)}
        onClick={onClick ?? togglePlayback}
        onLoadedMetadata={(event) => {
          // 元数据一到就算尺寸与时长：同步进度、上报原始尺寸、上报时长（都只在有值时）。
          onReady();
          syncProgress();
          const video = event.currentTarget;
          onNaturalSize?.(video.videoWidth, video.videoHeight);
          if (Number.isFinite(video.duration) && video.duration > 0) {
            onDuration?.(video.duration);
          }
        }}
        onLoadedData={onReady}
        onCanPlay={onReady}
        onTimeUpdate={syncProgress}
        onPause={() => setPlaying(false)}
        onPlay={() => {
          // 原生控件或键盘触发的播放绕过本组件的开关，这里补一次，维持同组单例播放的契约（F-016）。
          pauseSiblings();
          setPlaying(true);
        }}
        onEnded={() => setPlaying(false)}
      />
      {showControlBar && (
        /* §7.7 控制条：贴在画框下沿内侧，高 28，胶囊形，暗色底。
           §2.5 的媒体 token 里只有 `scrim`、`control-bg/fg` 已经是 Tailwind 颜色名，其余还没有
           对应类名（`tailwind.config.ts` 不在本任务文件范围内），因此以 CSS 变量写进 `style`——
           仍然用 token，不写字面值（D-007）。 */
        <div
          data-control-bar="video"
          className="absolute inset-x-1 bottom-1 flex h-7 items-center gap-1.5 rounded-full bg-media-scrim px-1.5 backdrop-blur-sm"
          style={{ background: "var(--mal-media-scrim)" }}
        >
          <button
            type="button"
            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full after:absolute after:-inset-3 after:content-['']"
            style={controlButtonStyle}
            onClick={(e) => {
              e.stopPropagation();
              togglePlayback();
            }}
            aria-label={playing ? t.pauseVideo : t.playVideo}
          >
            {playing ? (
              <Pause size={12} aria-hidden="true" />
            ) : (
              <Play size={12} aria-hidden="true" />
            )}
          </button>
          {/* 静音紧跟播放键；行尾留给下面的 `当前时间/总时长` 标签。 */}
          <button
            type="button"
            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full after:absolute after:-inset-3 after:content-['']"
            style={controlButtonStyle}
            onClick={(e) => {
              e.stopPropagation();
              setMuted(!muted);
            }}
            aria-label={muted ? t.unmuteVideo : t.muteVideo}
          >
            {muted ? (
              <VolumeX size={12} aria-hidden="true" />
            ) : (
              <Volume2 size={12} aria-hidden="true" />
            )}
          </button>
          {/* §7.7 进度：4px 胶囊轨道，28px 命中区。用原生 range 保住键盘契约
              （方向键 ±1s / Home / End）。轨道与滑块取固定媒体 token，不跟随主题（D-007）；
              已播放部分用元素自身的 `color`，交给下面的轨道渐变。 */}
          <input
            type="range"
            min="0"
            max="100"
            step="0.1"
            value={progress}
            className="h-7 min-w-0 flex-1 cursor-pointer"
            style={{
              appearance: "none",
              background: "transparent",
              color: "var(--mal-media-overlay-fg)",
              // `--mal-media-overlay-fg` 是纯 #fff 的 RGB 三元组；用已注册的两个 token 拼出已播/未播的分段。
              backgroundImage: `linear-gradient(to right, rgb(var(--mal-media-overlay-fg)) 0%, rgb(var(--mal-media-overlay-fg)) ${progress}%, var(--mal-media-overlay-muted) ${progress}%, var(--mal-media-overlay-muted) 100%)`,
              backgroundSize: "100% 4px",
              backgroundPosition: "center",
              backgroundRepeat: "no-repeat",
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => seek(Number(e.currentTarget.value))}
            aria-label={t.videoProgress}
          />
          {totalSeconds !== null && Number.isFinite(totalSeconds) && totalSeconds >= 0 && (
            /* §7.7：控制条尾端的 `当前时间/总时长`（10/500，tabular-nums）。左下时长胶囊
                在控制条渲染时让位，时长信息由这里承接，所有控制条档位一致。 */
            <span
              className="shrink-0 select-none pr-0.5 text-10 font-medium tabular-nums"
              style={overlayFgStyle}
            >
              {formatDuration(currentSeconds)} / {formatDuration(totalSeconds)}
            </span>
          )}
        </div>
      )}
    </>
  );
}

/** §7.7：20px 圆形控制按钮，底色取固定控制底色（D-007）。 */
const controlButtonStyle: CSSProperties = {
  background: "var(--mal-media-control-bg)",
  color: "rgb(var(--mal-media-control-fg))",
};

/**
 * §7.6 画框叠加层（D-015）。位置固定：左上类型图标 + 比例，右上状态/选中，左下时长，右下放大。
 *
 * 这里的元素都用 §2.5 的固定媒体 token，因此叠加层不随主题变化（D-007）——底下的画面也不变。
 * 密度按档位：F1 只显示状态与时长；F2/F3 显示全套；F0 完全不渲染叠加层（由调用方判断）。
 * 右上角在未选中时画的是固定白色的 8px 状态点（§2.4），保证压在任何画面上都能看清。
 */
function FrameOverlays({
  kind,
  ratio,
  tier,
  durationLabel,
  selected,
  stale,
  onZoom,
  labels,
}: {
  kind: MediaKind;
  ratio: string;
  tier: "compact" | "full";
  durationLabel: string | null;
  selected: boolean;
  stale: boolean;
  onZoom?: () => void;
  labels: { preview: string; expired: string };
}) {
  return (
    <>
      {tier === "full" && (
        <span
          data-overlay="top-left"
          className="pointer-events-none absolute left-1.5 top-1.5 flex h-5 select-none items-center gap-1 rounded-full px-1.5 backdrop-blur-sm"
          style={{ background: "var(--mal-media-scrim)" }}
        >
          {kind === "video" ? (
            <Film size={12} style={overlayFgStyle} aria-hidden="true" />
          ) : (
            <ImageIcon size={12} style={overlayFgStyle} aria-hidden="true" />
          )}
          <span className="text-10 font-semibold tabular-nums" style={overlayFgStyle}>
            {ratio}
          </span>
          {stale && (
            <span className="text-10 font-semibold" style={overlayFgStyle}>
              {labels.expired}
            </span>
          )}
        </span>
      )}
      <span data-overlay="top-right" className="pointer-events-none absolute right-1.5 top-1.5">
        {selected ? (
          <span
            className="media-selection-marker flex h-5 w-5 items-center justify-center rounded-full bg-accent"
            style={overlayFgStyle}
          >
            <Check size={12} aria-hidden="true" />
          </span>
        ) : (
          /* §2.4：8px 状态点。压在画面上时必须用固定叠加色，才能在任何画框上保持可读。 */
          <span
            data-state-dot="media"
            className="block h-2 w-2 rounded-full ring-1 ring-media-scrim"
            style={{ background: "rgb(var(--mal-media-overlay-fg))" }}
          />
        )}
      </span>
      {durationLabel && (
        <span
          data-overlay="bottom-left"
          className="pointer-events-none absolute bottom-1.5 left-1.5 flex h-5 select-none items-center rounded-full px-1.5 text-10 font-semibold tabular-nums backdrop-blur-sm"
          style={{ ...overlayFgStyle, background: "var(--mal-media-scrim)" }}
        >
          {durationLabel}
        </span>
      )}
      {tier === "full" && onZoom && (
        <button
          type="button"
          data-overlay="bottom-right"
          className="absolute bottom-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full after:absolute after:-inset-2.5 after:content-['']"
          style={controlButtonStyle}
          aria-label={labels.preview}
          onClick={(event) => {
            event.stopPropagation();
            onZoom();
          }}
        >
          <Maximize2 size={12} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

/** §2.5/D-007：`--mal-media-overlay-fg` 是两种主题下都固定的白色。 */
const overlayFgStyle: CSSProperties = { color: "rgb(var(--mal-media-overlay-fg))" };
