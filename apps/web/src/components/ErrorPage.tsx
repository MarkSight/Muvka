"use client";

/**
 * 共用的整页错误卡片：各段 `error.tsx` 与 `global-error.tsx` 都用它。
 *
 * 数据通道：无请求、无查询；标题、说明与错误对象由宿主（Next.js 的 error 边界）传入。
 * 边界：只负责展示与三个出口（重试 / 回首页 / 刷新），错误上报与 reset 语义归宿主；文案全由 props
 * 提供，默认英文，因为 `global-error.tsx` 在 i18n provider 之外。
 * 状态集合：详情区展开/收起（本地 state）；`error` 未传时不渲染详情入口。没有 loading 与空态。
 * 响应式：卡片 `max-w-md` 居中，按钮行 `flex-wrap`。动画：无（箭头图标仅表示展开方向）。
 * 已知限制：详情面板 id 固定为 `error-details-panel`，同一页同时出现两个 ErrorPage 时 id 会重复，目前
 * 每页最多一个。
 */

import { AlertTriangle, ChevronDown, ChevronRight, Home, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

/** 整页错误卡的入参：文案由调用方给全（默认英文），`error` 与 `onRetry` 可选。 */
export interface ErrorPageProps {
  /** 已翻译的错误标题。 */
  title: string;
  /** 已翻译的错误说明。 */
  message: string;
  /** 可选错误对象，用于可展开的技术详情；`digest` 是服务端摘要，便于对齐服务端日志。 */
  error?: { digest?: string; message?: string; stack?: string };
  /** 点重试时调用；不传则不渲染重试按钮。 */
  onRetry?: () => void;
  /** 重试按钮文案；默认英文「Try again」。 */
  retryLabel?: string;
  /** 回首页链接文案；默认英文「Go to Home」。 */
  goHomeLabel?: string;
  /** 刷新页面按钮文案；默认英文「Refresh page」。 */
  refreshLabel?: string;
  /** 错误详情折叠区文案；默认英文「Error details」。 */
  detailsLabel?: string;
}

/**
 * 渲染整页错误卡：标题、说明、可折叠详情与三个出口。
 *
 * 刷新按钮走整页重载，不依赖 Next.js 的段级 reset；回首页是站内链接；重试按钮只在 `onRetry` 存在时出现，
 * 由宿主决定它是段级 reset 还是整树重建。
 */
export function ErrorPage({
  title,
  message,
  error,
  onRetry,
  retryLabel = "Try again",
  goHomeLabel = "Go to Home",
  refreshLabel = "Refresh page",
  detailsLabel = "Error details",
}: ErrorPageProps) {
  const [showDetails, setShowDetails] = useState(false);

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface/90 p-4">
      <div className="w-full max-w-md rounded-xl border border-line bg-panel p-6">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-status-danger-soft">
            <AlertTriangle className="h-5 w-5 text-status-danger-fg" />
          </div>
          <h1 className="text-18 font-medium text-fg-heading">{title}</h1>
        </div>
        <p className="mb-6 text-14 text-fg-muted">{message}</p>

        {/* 可折叠的错误详情：按钮用 aria-expanded/aria-controls 关联面板，面板 id 见文件头的已知限制。 */}
        {error && (
          <>
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              className="mb-4 flex w-full items-center gap-2 rounded-lg bg-chip px-3 py-2 text-left text-12 text-fg-muted hover:text-fg"
              aria-expanded={showDetails}
              aria-controls="error-details-panel"
            >
              {showDetails ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )}
              <span className="font-medium">{detailsLabel}</span>
            </button>
            {showDetails && (
              <div
                id="error-details-panel"
                className="mb-4 max-h-48 overflow-auto rounded-lg bg-chip p-3 font-mono text-12"
              >
                {error.message && (
                  <div className="mb-2">
                    <span className="text-fg-muted">message: </span>
                    <span className="text-status-danger-fg">{error.message}</span>
                  </div>
                )}
                {error.digest && (
                  <div className="mb-2">
                    <span className="text-fg-muted">digest: </span>
                    <span className="text-fg">{error.digest}</span>
                  </div>
                )}
                {error.stack && (
                  <pre className="whitespace-pre-wrap break-all text-fg-muted">{error.stack}</pre>
                )}
              </div>
            )}
          </>
        )}

        <div className="flex flex-wrap gap-2">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="btn inline-flex items-center gap-1.5"
            >
              <RotateCcw className="h-4 w-4" />
              {retryLabel}
            </button>
          )}
          <Link href="/" className="btn btn-outline inline-flex items-center gap-1.5">
            <Home className="h-4 w-4" />
            {goHomeLabel}
          </Link>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn btn-outline inline-flex items-center gap-1.5"
          >
            <RefreshCw className="h-4 w-4" />
            {refreshLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
