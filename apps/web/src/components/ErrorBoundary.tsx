"use client";

// Icons are inline SVGs
import React from "react";

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode);

  // ── i18n overrides ──────────────────────────────────────────────
  /** Translated error title. Default: "Something went wrong" */
  errorTitle?: string;
  /** Translated error message. Default: "A rendering error occurred…" */
  errorMessage?: string;
  /** Translated retry button label. Default: "Retry" */
  retryLabel?: string;
  /** Translated "Error details" summary label. Default: "Error details" */
  detailsLabel?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Global error boundary that catches render errors anywhere in the subtree
 * and displays a fallback UI with a "Retry" button. Use the `fallback` prop
 * for custom fallback rendering; the default provides a minimal error card.
 *
 * Because this is a class component (required by React for error boundaries),
 * it cannot use hooks. The fallback UI is rendered inline below.
 *
 * i18n: pass translated strings via props (`errorTitle`, `errorMessage`,
 * `retryLabel`, `detailsLabel`); the defaults are English.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("[ErrorBoundary] Caught an exception:", error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      const error = this.state.error;
      const {
        fallback,
        errorTitle = "Something went wrong",
        errorMessage = "A rendering error occurred in this section. Try reloading the page or retrying.",
        retryLabel = "Retry",
        detailsLabel = "Error details",
      } = this.props;

      if (fallback) {
        if (typeof fallback === "function") {
          return fallback(error, this.handleReset);
        }
        return fallback;
      }

      // Default fallback UI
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
