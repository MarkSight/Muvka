"use client";

/**
 * 媒体灯箱：整屏取景的图片/视频查看器，画框按真实比例定尺寸，文字压不动画面。
 *
 * UI owner：灯箱外壳、画框与信息区；媒体元素本身归 `MediaPreview`，模态生命周期归 `useModalDialog`。
 * 数据通道：`src`/`kind`/`ratio`/`title`/`prompt` 由调用方传入；`src` 按需经 `resolveMediaSrc` 拼成
 * 受权 URL（`authorizedSrc` 为真时已是受权地址，原样使用）。本组件不取数、不缓存。
 * 渲染状态：正常（画框内媒体）、加载失败或没有 `src`（`t.uiPreviewFailed`）、mobile 档满宽。
 * 响应式：<768px（§1 断点，`matchMedia` 判断）时对话框满宽、画框高度改为 `min(60dvh, 100dvh - 160px)`；
 * 其余档位宽 `min(94vw, max(22rem, 画框宽 + 40px))`。
 * 动画：无自有动画；比例只在元数据到达时结算一次，避免抖动。
 * 不变量：被 `apps/web/src/app/p/[projectId]/assets/assetPreviewConsistency.test.ts`、
 * `productionAssetsPanel.test.ts` 与 `apps/web/src/app/resultVisualSystem.test.ts` 按源码文本扫描——
 * 必须保留 `resolveMediaSrc(projectId, src)`、`className="h-full w-full object-contain"`、
 * `<MediaPreview`、`fit="contain"`、`<details` 与 `panel result-surface result-structured`。
 */
import { useI18n } from "@/lib/i18n/provider";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type MediaKind, MediaPreview, resolveMediaSrc } from "./MediaPreview";
import { StateChip } from "./StateChip";
import { previewAspect, stageFrameSize } from "./mediaPreviewLayout";
import { useCompatPreview } from "./useCompatPreview";
import { useModalDialog } from "./useModalDialog";

/**
 * §7.5 舞台（F3）。画框在元数据到达后用真实比例定尺寸，之前用请求比例，只结算一次因而不会抖。
 *
 * `stageFrameSize` 用可用盒宽与「比例 × 盒高」两边同时约束画框，对话框再按画框定宽。舞台保持
 * 60dvh 高的固定盒子（沿用既有几何，本次只迁 token/行为，不改版式），媒体在其中 `contain`，
 * 这样竖幅图片不会把对话框撑宽。
 */
const STAGE_BOX_HEIGHT_DVH = 60;

/** §1 的 mobile 断点（768）以下为真；只用于 `matchMedia` 查询。 */
const MOBILE_QUERY = "(max-width: 767px)";

/**
 * 订阅 §1 断点，返回当前是否 mobile 档。
 *
 * 服务端渲染与首次客户端渲染都返回 false，`matchMedia` 在 effect 里订阅 change 事件并在卸载时退订。
 * 环境没有 `matchMedia`（jsdom 之外的老环境）时保持 false，不做降级测量。
 */
function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia(MOBILE_QUERY);
    const sync = () => setMobile(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return mobile;
}

/**
 * 渲染灯箱。
 *
 * 比例在图片 `onLoad` 或 `MediaPreview` 的 `onNaturalSize` 回调里结算一次，之后不再变。
 * `onClose` 同时挂到关闭按钮、原生 `cancel`（Escape）与 `useModalDialog` 的 close 桥接上。
 * 信息区（提示词）默认折叠，最高 18dvh 且独立滚动，长文本不会挤压画面。
 */
export function MediaLightbox({
  projectId,
  src,
  kind,
  ratio,
  title,
  prompt,
  authorizedSrc = false,
  meta,
  actions,
  onClose,
}: {
  projectId?: string;
  src: string | null | undefined;
  kind: MediaKind;
  ratio: string;
  title?: string;
  prompt?: string | null;
  /** `src` 已是受权站点 URL（如 `/api/media-versions/[id]`）时置真：原样使用，不再当项目内相对路径解析。 */
  authorizedSrc?: boolean;
  /**
   * 画框下方的元数据区（状态行、技术徽标等），渲染在提示词折叠区之前。
   * 纯插槽：创作时间线的详情弹层用它承载状态与徽标，资产面板不传则不渲染。
   */
  meta?: ReactNode;
  /** 元数据区下方的动作区（下载/引用/归档/删除等）。同为纯插槽。 */
  actions?: ReactNode;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useModalDialog(true);
  /** 加载失败的 URL；与当前 `url` 相同才显示失败提示，换媒体后自动恢复尝试。 */
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  /** 元数据给出的真实比例；null 表示还没读到，先用请求比例。 */
  const [naturalAspect, setNaturalAspect] = useState<number | null>(null);
  const isMobile = useIsMobileViewport();
  const url = authorizedSrc ? (src ?? null) : projectId ? resolveMediaSrc(projectId, src) : null;
  const compat = useCompatPreview({ url, state: "succeeded" });
  const displayAspect = naturalAspect ?? previewAspect(ratio);

  // §7.5「连续浏览时保持对话框宽度不小于上一次」：记住本次灯箱实例见过的最宽比例，
  // 于是在 9:16 与 21:9 之间连续翻页时外壳不会忽宽忽窄。
  const maxAspectRef = useRef(displayAspect);
  if (displayAspect > maxAspectRef.current) maxAspectRef.current = displayAspect;
  const stableAspect = Math.max(displayAspect, maxAspectRef.current);

  // §7.5：画框宽 = min(盒宽, 比例 × 盒高)，对话框宽度再跟着画框走。`stageFrameSize` 是该公式的
  // 唯一 owner（2026-09-22 契约第 2 条）。这里按单位盒计算，返回值就是比例形状下的宽度，
  // 再由 CSS 夹到 §7.5 的上限：画框不超过 64rem 宽（窄视口下 94vw 减内边距），也不超过舞台高度上限。
  const frame = stageFrameSize(stableAspect, { width: 64, height: STAGE_BOX_HEIGHT_DVH });
  // 对话框宽 = 画框宽 + §5.6 两侧各 20px 内边距，且不小于 22rem；mobile 档占满视口（§7.5）。
  const dialogWidth = isMobile ? "100vw" : `min(94vw, max(22rem, ${frame.width}rem + 40px))`;

  // 换媒体要重置失败标记与已测比例，并让「最宽比例」从新媒体的请求比例重新开始累计。
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new media URL resets the lightbox geometry
  useEffect(() => {
    setFailedSrc(null);
    setNaturalAspect(null);
    maxAspectRef.current = previewAspect(ratio);
  }, [url]);
  return (
    <dialog
      ref={ref}
      onCancel={onClose}
      aria-label={title || t.previewLabel}
      className="panel result-surface result-structured m-auto max-h-[94dvh] overflow-y-auto rounded-xl border border-line bg-raised p-4 shadow-modal backdrop:bg-[var(--mal-overlay-lightbox)]"
      style={{ width: dialogWidth }}
    >
      <header className="mb-3 flex items-center justify-between gap-3">
        <h2 className="min-w-0 truncate text-18 font-medium text-fg-heading">
          {title || t.previewLabel}
        </h2>
        <button type="button" className="btn-ghost shrink-0" aria-label={t.close} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {/* §7.3 F3：画框 12px 圆角，信箱底色。 */}
      <div
        className="flex h-[60dvh] min-h-32 w-full items-center justify-center overflow-hidden rounded-xl border border-line bg-letterbox"
        style={isMobile ? { height: "min(60dvh, 100dvh - 160px)" } : undefined}
      >
        {!url || (failedSrc === url && !compat.isCompat && compat.status !== "queued") ? (
          <output className="p-4 text-14 text-fg-muted">{t.uiPreviewFailed}</output>
        ) : compat.status === "queued" ? (
          <div className="flex flex-col items-center justify-center gap-2 text-fg">
            <StateChip state="running" showSpinner />
            <span className="text-12 text-fg-muted">{t.compatPreviewPreparing}</span>
          </div>
        ) : kind === "image" ? (
          <div className="relative flex h-full w-full items-center justify-center">
            <img
              src={compat.isCompat && compat.compatUrl ? compat.compatUrl : url}
              alt={title || t.previewLabel}
              className="h-full w-full object-contain"
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth > 0 && naturalHeight > 0) {
                  setNaturalAspect(naturalWidth / naturalHeight);
                }
              }}
              onError={() => {
                if (url?.startsWith("/api/") && compat.status === "idle") {
                  compat.requestCompat();
                } else {
                  setFailedSrc(url);
                }
              }}
            />
            {compat.isCompat && (
              <span
                data-testid="compat-preview-badge"
                className="pointer-events-none absolute bottom-2 left-2 z-10 flex h-5 select-none items-center gap-1 rounded-full px-2 text-10 font-semibold backdrop-blur-sm text-fg-primary"
                style={{ background: "var(--mal-media-scrim)" }}
              >
                {t.compatPreviewBadge}
              </span>
            )}
          </div>
        ) : (
          <MediaPreview
            projectId={projectId}
            authorizedSrc={authorizedSrc}
            src={src}
            kind={kind}
            ratio={ratio}
            state="succeeded"
            fit="contain"
            frame="stage"
            className="h-full w-full"
            onNaturalSize={(width, height) => setNaturalAspect(width / height)}
          />
        )}
      </div>
      {meta}
      {actions}
      {prompt && (
        // §7.5：信息区在画框下方、独立滚动，高度上限 18dvh，文字压不动画面。
        <details className="mt-3">
          <summary className="cursor-pointer text-13 text-fg-muted">{t.assetPromptLabel}</summary>
          <p className="mt-2 max-h-[18dvh] overflow-y-auto whitespace-pre-wrap break-words text-12 text-fg-muted">
            {prompt}
          </p>
        </details>
      )}
    </dialog>
  );
}
