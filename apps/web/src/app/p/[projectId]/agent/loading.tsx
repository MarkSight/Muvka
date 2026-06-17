"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function AgentLoading() {
  const { t } = useI18n();
  return (
    <div className="flex h-[calc(100vh-3rem)] gap-4">
      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <LoadingPanel label={t.loading} className="min-h-full" />
      </section>
      <aside className="w-72 shrink-0 space-y-4 overflow-y-auto">
        <div className="panel h-24 p-3" />
        <div className="panel h-56 p-3" />
        <div className="panel h-36 p-3" />
      </aside>
    </div>
  );
}
