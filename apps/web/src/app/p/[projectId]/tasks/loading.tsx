"use client";

import { StageLoadingShell } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 任务队列分段的加载占位：只渲染标题与统一的加载面板，不画表格骨架。
 *
 * 同构：`skills/loading.tsx` 写法相同，仅标题的 i18n key 不同。
 */
export default function TasksLoading() {
  const { t } = useI18n();
  return <StageLoadingShell title={t.tasks} loadingLabel={t.loading} />;
}
