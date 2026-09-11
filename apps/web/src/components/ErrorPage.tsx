"use client";

import { useI18n } from "@/lib/i18n/provider";
import { Home, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";

export function ErrorPage({
  error,
  reset,
  showRefresh = false,
}: {
  error: Error & { digest?: string };
  reset: () => void;
  showRefresh?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-h-screen items-center justify-center bg-black/90">
      <div className="w-full max-w-md rounded-lg border border-edge bg-panel p-6 shadow-xl">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-950">
            <span className="text-lg text-red-400">!</span>
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">{t.error_title}</h2>
            <p className="text-sm text-zinc-400">{t.error_description}</p>
          </div>
        </div>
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
          {showRefresh && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="btn-ghost inline-flex items-center gap-1.5"
            >
              <RefreshCw className="h-4 w-4" />
              {t.error_refresh}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
