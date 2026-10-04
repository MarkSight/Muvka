"use client";

/**
 * 参考缩略图条：把参考渲染成输入框旁的缩略图牌堆（首页会话式生成与项目选择 D-002 #2/D-014）。
 *
 * 2026-09-25 输入卡重设计：行式列表改为缩略图条，随后按图2/图3 反馈改为重叠牌堆。
 * 数据通道：`props.inputs`（composer 持有的 `recipe.inputs`）→ 本组件；只把 `onRemove(key)` 报告给
 * 父级，父级重算 recipe。
 * 边界：不重排、不去重、不改 recipe——序号与身份键规则在 `creationComposerModel`；刻意不提供拖拽排序，
 * 排序状态只存在于 composer 的 `recipe.inputs`。生成卡当前渲染的图形化参考舞台是
 * `ComposerReferenceStage`，两边共用下面的 `referenceRoleLabel`。
 * 渲染：图片走授权媒体入口（`/api/media-versions/[id]`，浏览器缩放）显示已存媒体；视频与音频渲染种类
 * 磁贴；角色标签与从 1 开始的序号是磁贴的可访问文本。
 * 牌堆（图2/图3）：磁贴叠成牌堆（顶张完整可见、后面的向右露一条边），悬停或聚焦时展开成一行，
 * 悬停单张时在角色标签上方浮出不可交互的详情预览。牌堆最多五张，第 6 张起由 CSS 用 `visibility`
 * 隐藏，所以牌堆与展开行都不随参考数量增长；几何参数（`--ref-*`）在本文件设置、在 `creationHome.css` 消费。
 * 20261004 反馈：composer 停靠在时间线列顶（`.creation-center` 滚动容器）时上方放不下 186px
 * 预览，向上浮出会被滚动容器上缘裁掉——悬停/聚焦时测量可用空间，不够就把预览沿
 * `--ref-zoom-shift` 向下压回可视区（空间充足时为 0，设计稿观感不变）。
 * 状态集合：空列表返回 null，不渲染空容器。响应式：由外层容器控制。动画：无。
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { Film, Music, X } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useRef } from "react";
import { referenceInputKey } from "./creationComposerModel";

/** 参考角色的 i18n 名称（与资产选择卡共用同一套文案）。 */
export function referenceRoleLabel(t: Dict, role: GenerationInputRole): string {
  switch (role) {
    case "first_frame":
      return t.generationComposerRoleFirstFrame;
    case "last_frame":
      return t.generationComposerRoleLastFrame;
    case "reference_image":
      return t.generationComposerRoleReferenceImage;
    case "reference_video":
      return t.generationComposerRoleReferenceVideo;
    case "reference_audio":
      return t.generationComposerRoleReferenceAudio;
    case "edit_target":
      return t.generationComposerRoleEditTarget;
  }
}

/** 列表的渲染入参；全是报告型回调，组件不持有参考状态。 */
export interface ReferenceTrayProps {
  /** 草稿的参考输入（状态由 composer 持有，D-016）。 */
  inputs: readonly GenerationRecipeInput[];
  /** 按身份键（`versionId:role`）移除；父级重算。 */
  onRemove: (key: string) => void;
}

/**
 * 磁贴的展示种类，由参考角色推出；composer 的 @ 提及菜单（20261004 反馈：菜单行也要配缩略图）
 * 共用同一套规则，图片之外的种类渲染种类图标而不是破图。
 */
export function inputMediaKind(role: GenerationInputRole): "image" | "video" | "audio" {
  if (role === "reference_video") return "video";
  if (role === "reference_audio") return "audio";
  return "image";
}

/*
 * 图2/图3 的牌堆几何，与 composer 共用：附件列与参考条根节点都带这些自定义属性，
 * 上传 chip（参考条的同级元素）才能靠 CSS 跟着展开。
 *
 * 20260925 反馈：牌堆最多显示五张——第 6 张起由 CSS 直接隐藏
 * （`.generation-composer-thumb:nth-child(n + 6)`），所以下面 cascade 的上限 4 同时是布局上限与
 * 可见性上限，`--ref-last`（chip 跟展开的锚点）也封顶到同一个 4：chip 最多跟到第 5 张。
 * 因为只有五张会展开，展开间距是常量 72px（旧的 640/count 收缩只是为了在卡上容纳不定长的一行）。
 *
 * cascade 上限 4 还必须与 CSS 里为牌堆预留 104px 足迹的间距（`.generation-composer-body` 上的
 * `--ref-sliver-max`）保持同步——把 `--ref-cascade`/`--ref-last` 调大就会顶到提示词输入框。
 */
/**
 * 参考牌堆的几何自定义属性：`--ref-cascade` 是可见牌的重叠层数，`--ref-last` 是上传 chip 跟随的锚点，
 * `--ref-fan` 是展开间距。附件列（`GenerationComposer` 的 `.generation-composer-attachments`）与参考条
 * 根节点都带这套变量，上传 chip 才能靠 CSS 跟着牌堆展开；逐张的 `--ref-i` 由每个磁贴自己设置。
 * cascade 上限 4 同时是布局上限与可见性上限（CSS 隐藏第 6 张起的牌），所以展开间距是常量 72px；
 * 调大它就会顶到提示词输入框（与 CSS 的 `--ref-sliver-max` 保持同步）。
 */
export function referenceDeckStyle(inputs: readonly GenerationRecipeInput[]): CSSProperties {
  const count = inputs.length;
  const cascade = Math.min(Math.max(count - 1, 0), 4);
  return {
    "--ref-cascade": cascade,
    "--ref-last": cascade,
    "--ref-fan": "72px",
  } as CSSProperties;
}

/*
 * 详情预览的浮出几何，与 creationHome.css 的 `.generation-composer-thumb-zoom` 保持同步：
 * 176px 见方、`bottom: calc(100% + 10px)` 的 10px 间隙。钳制量按这两个常数折算，
 * 改 CSS 几何时必须一起改。
 */
const ZOOM_SIZE = 176;
const ZOOM_GAP = 10;
/**
 * 渲染参考牌堆：缩略图按 `ordinal` 排序，顶张完整可见、后面的向右露一条边；悬停或聚焦时展开成一行，
 * 悬停单张时在角色标签上方浮出不可交互的详情预览。空列表返回 null，不渲染空容器。
 * 移除只把身份键报告给父级，重排与去重都不在组件里做。
 */
export function ReferenceTray(props: ReferenceTrayProps) {
  const { t } = useI18n();
  const armedThumbRef = useRef<HTMLElement | null>(null);

  /**
   * 把被指牌面的详情预览钳进可视区（20261004 反馈）。测量牌面到裁剪边界的可用空间：
   * 视口上缘是兜底边界，所有 overflow ≠ visible 的祖先（时间线列 `.creation-center` 等）
   * 的上缘各是一道边界，取所需的最大下移量写入牌面的 `--ref-zoom-shift`；空间充足时为 0。
   * 只在悬停/聚焦时触发，纯展示层不参与布局。
   */
  const clampZoomIntoView = useCallback((thumb: Element): void => {
    const li = thumb.closest<HTMLElement>("[data-reference-thumb]");
    if (!li) return;
    armedThumbRef.current = li;
    const zoomTop = li.getBoundingClientRect().top - ZOOM_GAP - ZOOM_SIZE;
    let shift = Math.max(0, -zoomTop);
    for (let node = li.parentElement; node; node = node.parentElement) {
      if (window.getComputedStyle(node).overflowY === "visible") continue;
      shift = Math.max(shift, node.getBoundingClientRect().top - zoomTop);
    }
    li.style.setProperty("--ref-zoom-shift", `${Math.round(shift)}px`);
  }, []);

  useEffect(() => {
    // 悬停期间时间线列仍在滚动（牌面相对上缘移动），钳制量随之失效；capture 才能收到
    // 滚动容器的 scroll 事件，对最近一次点亮的牌面重算。
    const onScroll = (): void => {
      const li = armedThumbRef.current;
      if (li) clampZoomIntoView(li);
    };
    document.addEventListener("scroll", onScroll, true);
    return () => document.removeEventListener("scroll", onScroll, true);
  }, [clampZoomIntoView]);

  const ordered = [...props.inputs].sort((a, b) => a.ordinal - b.ordinal);
  if (ordered.length === 0) return null;

  return (
    <div
      className="generation-composer-references"
      data-reference-tray="true"
      style={referenceDeckStyle(props.inputs)}
      onPointerOver={(event) => clampZoomIntoView(event.target as Element)}
      onFocus={(event) => clampZoomIntoView(event.target as Element)}
    >
      <ul className="generation-composer-thumb-list">
        {ordered.map((input, index) => {
          const label = input.label ?? input.mediaVersionId;
          const kind = inputMediaKind(input.role);
          const meta = `${referenceRoleLabel(t, input.role)} · #${input.ordinal + 1}`;
          return (
            <li
              key={referenceInputKey(input)}
              className="generation-composer-thumb"
              data-reference-role={input.role}
              data-reference-thumb="true"
              title={`${label} · ${meta}`}
              style={{ "--ref-i": index } as CSSProperties}
            >
              {kind === "image" ? (
                <img
                  src={mediaVersionUrl(input.mediaVersionId)}
                  alt={`${label} ${meta}`}
                  loading="lazy"
                />
              ) : (
                <span className="generation-composer-thumb-kind" aria-hidden="true">
                  {kind === "video" ? <Film size={20} /> : <Music size={20} />}
                </span>
              )}
              {/* 图3：牌被悬停或键盘聚焦时，在卡片上方浮出的不可交互详情预览；
                  上方放不下时由 clampZoomIntoView 的 `--ref-zoom-shift` 压回可视区。 */}
              <span
                className="generation-composer-thumb-zoom"
                data-reference-zoom="true"
                aria-hidden="true"
              >
                {kind === "image" ? (
                  <img src={mediaVersionUrl(input.mediaVersionId)} alt="" loading="lazy" />
                ) : (
                  <span className="generation-composer-thumb-zoom-kind" aria-hidden="true">
                    {kind === "video" ? <Film size={36} /> : <Music size={36} />}
                  </span>
                )}
                <span className="generation-composer-thumb-zoom-tag">{meta}</span>
              </span>
              <span className="sr-only">{meta}</span>
              <button
                type="button"
                className="generation-composer-thumb-remove"
                aria-label={t.generationComposerReferenceRemove}
                onClick={() => props.onRemove(referenceInputKey(input))}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
