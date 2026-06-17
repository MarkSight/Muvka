"use client";

import { StageLoadingShell } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function SkillsLoading() {
  const { t } = useI18n();
  return <StageLoadingShell title={t.skills} loadingLabel={t.loading} />;
}
