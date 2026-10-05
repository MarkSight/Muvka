"use client";

/**
 * 任务队列的浏览器徽标：把「离开期间新结束的任务数」写到标签页标题与 favicon 上。
 *
 * 数据来源：`useTaskQueue(projectId)` 的活动计数与 `newlyTerminalSinceLastRender` → 本 hook →
 * `document.title` 与 `link[rel="icon"]`。不发请求、不落库。
 * 状态集合：页面可见时计数恒为 0（用户就在看，不存在未读）；隐藏期间每出现一个终态任务加一，
 * 回到可见立即清零。
 * 降级：改标题、改 favicon、读 CSS 变量都是可选增强，任何一步失败只跳过它——队列与任务处理不受影响。
 * 时序：favicon 要先把原图标读进 `Image` 再画，是异步的；计数变化或卸载时用 `cancelled` 标记放弃这次绘制。
 */
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useRef, useState } from "react";
import { useTaskQueue } from "./taskQueueStore";

/** favicon 角标最多显示的位数：超过就显示成「9+」，小图标里不至于挤成一团。 */
export const FAVICON_BADGE_MAX_DIGIT = 9;
/** 页面里找不到 `link[rel="icon"]` 时使用的默认图标路径。 */
const DEFAULT_FAVICON_HREF = "/favicon.png";

/** 徽标文案只用到字典里的 `queueTitleBadge`。 */
type BadgeLabels = Pick<Dict, "queueTitleBadge">;

/** 角标数字文案：超过 `FAVICON_BADGE_MAX_DIGIT` 显示「9+」，负数夹到 0。 */
export function formatFaviconBadgeCount(count: number): string {
  return count > FAVICON_BADGE_MAX_DIGIT
    ? `${FAVICON_BADGE_MAX_DIGIT}+`
    : String(Math.max(0, count));
}

/**
 * 在原标题前加一个 `(N)` 计数前缀；数量为 0 或负数时原样返回。
 *
 * 前缀形状从字典的 `queueTitleBadge` 里取第一个括号段，各语言的括号写法不同；字典给不出括号段时
 * 退回 `(N)`。只改标题，不动 favicon。
 */
export function formatDocumentBadgeTitle(
  originalTitle: string,
  count: number,
  labels?: BadgeLabels,
): string {
  if (count <= 0) return originalTitle;

  const template = labels?.queueTitleBadge.replace("{count}", String(count));
  const templatePrefix = template?.match(/^\s*\([^)]*\)/)?.[0]?.trim();
  return `${templatePrefix ?? `(${count})`} ${originalTitle}`;
}

/** 取 `link[rel="icon"]`；SSR 或查询失败时返回 null，调用方按「没有图标」处理。 */
function faviconLink(): HTMLLinkElement | null {
  if (typeof document === "undefined") return null;
  try {
    return document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  } catch {
    return null;
  }
}

/** 把 favicon 恢复成传入的原始地址；图标缺失或设置失败都静默跳过。 */
function restoreFavicon(originalHref: string): void {
  const link = faviconLink();
  if (!link) return;
  try {
    link.setAttribute("href", originalHref);
  } catch {
    // 换 favicon 只是增强，失败就算了。
  }
}

/**
 * 把计数画进 favicon：载入原图标 → 画到画布 → 右下角叠一个实心圆加数字 → 写回 `link.href`。
 *
 * `count <= 0` 时只恢复原图标。图像加载是异步的，加载完成后先查 `isCancelled()` 再绘制，
 * 避免把已经过时的计数画上去。整段绘制是可选增强：没有 canvas、没有 `Image` 或图标读不出来都直接放弃。
 * 圆点半径为边长的 0.28（不小于 5px），字号为边长的 0.38（不小于 9px），保证 16px 图标也读得出。
 */
function drawFaviconBadge(count: number, originalHref: string, isCancelled: () => boolean): void {
  if (count <= 0) {
    restoreFavicon(originalHref);
    return;
  }

  const link = faviconLink();
  if (!link || typeof Image === "undefined") return;

  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;

    const image = new Image();
    image.onload = () => {
      if (isCancelled()) return;
      try {
        const size = Math.max(16, image.naturalWidth || image.width || 32);
        canvas.width = size;
        canvas.height = size;
        context.drawImage(image, 0, 0, size, size);

        const badgeText = formatFaviconBadgeCount(count);
        const radius = Math.max(5, Math.round(size * 0.28));
        const centerX = size - radius;
        const centerY = size - radius;
        context.fillStyle = resolveCssColor("--mal-status-danger", "crimson");
        context.beginPath();
        context.arc(centerX, centerY, radius, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = resolveCssColor("--mal-media-overlay-fg", "white");
        context.font = `700 ${Math.max(9, Math.round(size * 0.38))}px ${resolveBadgeFontFamily()}`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(badgeText, centerX, centerY);

        if (!isCancelled()) link.setAttribute("href", canvas.toDataURL("image/png"));
      } catch {
        // 画布只是增强；画不出来时标题上的计数仍然有用。
      }
    };
    // 原图标读不出来就什么都不做，标题里的计数仍然可见。
    image.onerror = () => undefined;
    image.src = originalHref || DEFAULT_FAVICON_HREF;
  } catch {
    // 非浏览器环境或受限运行时里 canvas/Image 可能不可用。
  }
}

// Canvas 的 `fillStyle` 不认 `var(--mal-*)` 令牌（没有层叠上下文），所以在绘制时从文档根读它的
// 计算值。兜底值用 CSS 颜色关键字，不写十六进制或 `rgb()` 数字色值（`designSystemDiscipline.test.ts`
// 扫这两类写法），变量缺失时也能尽量贴近原意。
/** 取 CSS 变量的计算值并包成 `rgb(...)`；读不到（SSR、变量未定义、取值抛错）时返回兜底关键字。 */
function resolveCssColor(varName: string, fallbackKeyword: string): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return fallbackKeyword;
  }
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return raw ? `rgb(${raw})` : fallbackKeyword;
  } catch {
    return fallbackKeyword;
  }
}

/**
 * 角标数字用的字族：读文档根的 `--font-ui` 计算值（去首尾空白），与界面正文同族。
 * canvas 的 `font` 不认 `var()`，所以要在绘制时取值；读不到（SSR、变量为空、取值抛错）退回 `sans-serif`。
 */
export function resolveBadgeFontFamily(): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return "sans-serif";
  }
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim();
    return raw || "sans-serif";
  } catch {
    return "sans-serif";
  }
}

/** 当前文档可见性；SSR 时按 `visible` 处理，不把服务端渲染当成「页面隐藏」。 */
function currentVisibility(): DocumentVisibilityState {
  return typeof document === "undefined" ? "visible" : document.visibilityState;
}

/**
 * 把任务队列的未读终态数挂到标题与 favicon 上。
 *
 * `projectId` 只用于订阅对应项目的队列；组件卸载或切项目时退订由 `useTaskQueue` 负责，本 hook 只清掉
 * 绘制回调（`cancelled`）与 visibilitychange 监听。
 * 计数键是 `${id}:${state}:${endTime}`，同一次终态只计一次，重渲染不会重复累加。
 */
export function useDocumentBadge(projectId: string): void {
  const { t } = useI18n();
  const { activeCount: _activeCount, newlyTerminalSinceLastRender } = useTaskQueue(projectId);
  const [visibilityState, setVisibilityState] = useState(currentVisibility);
  const [unreadCount, setUnreadCount] = useState(0);
  /** 首渲染时的原标题与原图标，徽标清零时恢复成它们。 */
  const [originalTitle] = useState(() => (typeof document === "undefined" ? "" : document.title));
  const [originalFaviconHref] = useState(() => {
    const link = faviconLink();
    return link?.getAttribute("href") || DEFAULT_FAVICON_HREF;
  });
  /** 已计过数的终态键，防止同一次结束被重复计数。 */
  const countedTransitions = useRef(new Set<string>());

  useEffect(() => {
    if (typeof document === "undefined") return;

    const onVisibilityChange = () => {
      const nextVisibility = document.visibilityState;
      setVisibilityState(nextVisibility);
      // 用户回到页面就算已读，计数清零。
      if (nextVisibility === "visible") setUnreadCount(0);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  useEffect(() => {
    // 只在页面隐藏期间累计，且队列快照里确实有新终态时才动计数。
    if (visibilityState !== "hidden" || newlyTerminalSinceLastRender.length === 0) return;

    const unseenTransitions = newlyTerminalSinceLastRender.filter((task) => {
      const transition = `${task.id}:${task.state}:${task.endTime ?? ""}`;
      if (countedTransitions.current.has(transition)) return false;
      countedTransitions.current.add(transition);
      return true;
    });
    if (unseenTransitions.length > 0) {
      setUnreadCount((count) => count + unseenTransitions.length);
    }
  }, [newlyTerminalSinceLastRender, visibilityState]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    try {
      document.title = formatDocumentBadgeTitle(originalTitle, unreadCount, t);
    } catch {
      // 标题更新是可选增强，出错也不能影响任务处理。
    }

    let cancelled = false;
    drawFaviconBadge(unreadCount, originalFaviconHref, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [originalFaviconHref, originalTitle, t, unreadCount]);
}
