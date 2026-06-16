"use client";

import { useI18n } from "@/lib/i18n/provider";

/**
 * Shown in the content area while a project stage's route segment is still
 * resolving. The sidebar (defined in this segment's layout) stays mounted, so
 * the user sees the app frame immediately with a loading indicator instead of a
 * blank pane — even on the heavier stages (canvas, production).
 */
export default function ProjectStageLoading() {
  const { t } = useI18n();
  return (
    <div className="flex h-full items-center justify-center">
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-zinc-600 border-t-accent" />
        {t.loading}
      </div>
    </div>
  );
}
