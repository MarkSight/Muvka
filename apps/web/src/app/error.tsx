"use client";

import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, ChevronDown, ChevronRight, Home, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = useI18n();
  const [showDetails, setShowDetails] = useState(false);

  useEffect(() => {
    console.error("Unhandled error:", error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-black/90 p-4">
      <div className="w-full max-w-md rounded-lg border border-edge bg-panel p-6 shadow-xl">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/10">
            <AlertTriangle className="h-5 w-5 text-red-400" />
          </div>
          <h1 className="text-lg font-semibold text-white">{t.error_title}</h1>
        </div>
        <p className="mb-6 text-sm text-zinc-400">{t.error_description}</p>

        {/* Collapsible error details */}
        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          className="mb-4 flex w-full items-center gap-2 rounded-md bg-black/20 px-3 py-2 text-left text-xs text-zinc-500 hover:text-zinc-300"
        >
          {showDetails ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <span className="font-medium">"Error details"</span>
        </button>
        {showDetails && (
          <div className="mb-4 max-h-48 overflow-auto rounded-md bg-black/30 p-3 font-mono text-xs">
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
              <pre className="whitespace-pre-wrap break-all text-zinc-400">
                {error.stack}
              </pre>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => reset()}
            className="btn inline-flex items-center gap-1.5"
          >
            <RotateCcw className="h-4 w-4" />
            {t.error_retry}
          </button>
          <Link href="/" className="btn-ghost inline-flex items-center gap-1.5">
            <Home className="h-4 w-4" />
            {t.error_go_home}
          </Link>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn-ghost inline-flex items-center gap-1.5"
          >
            <RefreshCw className="h-4 w-4" />
            {t.error_refresh}
          </button>
        </div>
      </div>
    </div>
  );
}
