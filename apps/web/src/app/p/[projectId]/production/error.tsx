"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * production 阶段路由的错误边界：`production/page.tsx` 渲染或数据加载抛错时由 Next.js 渲染本组件。
 *
 * `reset()` 只重挂载这一段渲染树，不会重试任何已提交的生成任务；刷新后页面从数据库重新取数。
 * 同构：`app/error.tsx`、`novel/error.tsx`、`tasks/error.tsx` 与本文件只有文件头不同，实现一处改动要同步其余几处。
 */
export default function ErrorPageRoute({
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
    <ErrorPage
      title={t.error_title}
      message={t.error_description}
      error={error}
      onRetry={() => reset()}
      retryLabel={t.error_retry}
      goHomeLabel={t.error_go_home}
      refreshLabel={t.error_refresh}
      detailsLabel={t.error_details}
    />
  );
}
