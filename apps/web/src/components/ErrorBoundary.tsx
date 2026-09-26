"use client";

/**
 * 全局渲染错误边界：接住子树里的渲染异常，显示带「重试」的兜底 UI。
 *
 * 数据通道：无请求、无查询；错误只来自 React 的渲染异常。
 * 边界：它挂在主题与 i18n 之外（见 `AppProviders`），兜底文案只能由 props 传入，默认英文；需要本地化的
 * 宿主自己传 `errorTitle` 等。
 * 状态集合：`error === null` 时透传 children；非 null 时渲染 `fallback`（可传节点或函数）或内置错误卡。
 * 响应式：兜底卡 `max-w-md` 居中、`min-h-[40vh]`；无专有断点。动画：无。
 */

// 图标用内联 SVG，避免为一个图标引入依赖。
import React from "react";

/** 错误边界的入参：子树、可选自定义兜底，以及四个可覆盖的文案。 */
export interface ErrorBoundaryProps {
  children: React.ReactNode;
  /** 自定义兜底：节点直接用，函数会收到错误与重置回调（重置只清错误态，不重挂子树）。 */
  fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode);

  // ── i18n 覆盖文案 ───────────────────────────────────────────────
  /** 错误标题；默认英文「Something went wrong」。 */
  errorTitle?: string;
  /** 错误说明；默认英文，提示在这块区域发生了渲染错误。 */
  errorMessage?: string;
  /** 重试按钮文案；默认英文「Retry」。 */
  retryLabel?: string;
  /** 错误详情折叠区的标题；默认英文「Error details」。 */
  detailsLabel?: string;
}

interface ErrorBoundaryState {
  /** null = 子树正常；非 null 时渲染兜底 UI，并由「重试」按钮清回 null。 */
  error: Error | null;
}

/**
 * 渲染错误边界本体。
 *
 * 接住子树任意深度的渲染异常并显示兜底 UI；`fallback` 可自定义，默认是一张最小错误卡（标题、说明、
 * 可展开的 message/stack、重试按钮）。因为是类组件（React 的错误边界只支持类），不能用 hook，兜底 UI
 * 直接内联在下面。
 * i18n：文案经 props 传入（`errorTitle`、`errorMessage`、`retryLabel`、`detailsLabel`），默认英文。
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  /** 只记错误对象，不在渲染期做副作用——副作用在 `componentDidCatch` 里做。 */
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  /** 把异常与组件栈打到控制台，便于从用户日志里定位；不做上报。 */
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("[ErrorBoundary] Caught an exception:", error, info.componentStack);
  }

  /** 「重试」按钮：只清错误态，让子树重新渲染；若错误仍在会再次进入兜底。 */
  private handleReset = () => {
    this.setState({ error: null });
  };

  /** 正常时透传 children；出错时先走 `fallback`（节点或函数），否则渲染内置错误卡。 */
  render() {
    if (this.state.error) {
      const error = this.state.error;
      const {
        fallback,
        // 默认文案是英文：这个边界供没有 i18n 的宿主复用，需要本地化的调用方传 props。
        errorTitle = "Something went wrong",
        errorMessage = "A rendering error occurred in this section. Try reloading the page or retrying.",
        retryLabel = "Retry",
        detailsLabel = "Error details",
      } = this.props;

      // 有 fallback 就完全交给它，内置错误卡不再渲染。
      if (fallback) {
        if (typeof fallback === "function") {
          return fallback(error, this.handleReset);
        }
        return fallback;
      }

      // 内置兜底 UI：最小错误卡，只依赖内联样式类与默认文案。
      return (
        <div className="flex min-h-[40vh] items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-status-danger-border bg-panel p-6">
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-status-danger-soft">
                <svg
                  aria-hidden="true"
                  className="h-5 w-5 text-status-danger-fg"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                  />
                </svg>
              </div>
              <h1 className="text-18 font-medium text-fg-heading">{errorTitle}</h1>
            </div>
            <p className="mb-4 text-14 text-fg-muted">{errorMessage}</p>
            {error.message && (
              <details className="mb-4 rounded-lg bg-chip px-3 py-2">
                <summary className="cursor-pointer text-12 font-medium text-fg-muted hover:text-fg">
                  {detailsLabel}
                </summary>
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all text-12 text-status-danger-fg">
                  {error.message}
                  {"\n"}
                  {error.stack}
                </pre>
              </details>
            )}
            <button
              type="button"
              onClick={this.handleReset}
              className="btn inline-flex items-center gap-1.5"
            >
              <svg
                aria-hidden="true"
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182"
                />
              </svg>
              {retryLabel}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
