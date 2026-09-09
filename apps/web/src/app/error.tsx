"use client";

import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, Home, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useEffect } from "react";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = useI18n();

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
