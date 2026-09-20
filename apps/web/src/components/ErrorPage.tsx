"use client";

import { AlertTriangle, ChevronDown, ChevronRight, Home, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

export interface ErrorPageProps {
  /** Translated error title (e.g. "Something went wrong") */
  title: string;
  /** Translated error description */
  message: string;
  /** Optional error object for expandable technical details */
  error?: { digest?: string; message?: string; stack?: string };
  /** Called when the user clicks the retry/try-again button */
  onRetry?: () => void;
  /** Label for the retry button. Defaults to "Try again" */
  retryLabel?: string;
  /** Label for the "Go to Home" link. Defaults to "Go to Home" */
  goHomeLabel?: string;
  /** Label for the "Refresh page" button. Defaults to "Refresh page" */
  refreshLabel?: string;
  /** Label for the expandable error details section. Defaults to "Error details" */
  detailsLabel?: string;
}

/**
 * Shared error page UI component used by route-level error.tsx files and
 * GlobalErrorBoundary. Renders a centred card with title, message, optional
 * expandable error details, retry / go-home / refresh actions.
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
      <div className="w-full max-w-md rounded-lg border border-edge bg-panel p-6 shadow-xl">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
            <AlertTriangle className="h-5 w-5 text-red-400" />
          </div>
          <h1 className="text-lg font-semibold text-white">{title}</h1>
        </div>
        <p className="mb-6 text-sm text-zinc-400">{message}</p>

        {/* Collapsible error details */}
        {error && (
          <>
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              className="mb-4 flex w-full items-center gap-2 rounded-md bg-panel/20 px-3 py-2 text-left text-xs text-zinc-500 hover:text-zinc-300"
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
                className="mb-4 max-h-48 overflow-auto rounded-md bg-panel/30 p-3 font-mono text-xs"
              >
                {error.message && (
                  <div className="mb-2">
                    <span className="text-zinc-500">message: </span>
                    <span className="text-red-300">{error.message}</span>
                  </div>
                )}
                {error.digest && (
                  <div className="mb-2">
                    <span className="text-zinc-500">digest: </span>
                    <span className="text-zinc-300">{error.digest}</span>
                  </div>
                )}
                {error.stack && (
                  <pre className="whitespace-pre-wrap break-all text-zinc-400">{error.stack}</pre>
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
          <Link href="/" className="btn-ghost inline-flex items-center gap-1.5">
            <Home className="h-4 w-4" />
            {goHomeLabel}
          </Link>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn-ghost inline-flex items-center gap-1.5"
          >
            <RefreshCw className="h-4 w-4" />
            {refreshLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
