"use client";

import { StageLoadingShell } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function TasksLoading() {
  const { t } = useI18n();
  return <StageLoadingShell title={t.tasks} loadingLabel={t.loading} />;
}
