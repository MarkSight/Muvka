"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 音效库分段的错误兜底：该路由段渲染抛错时由 Next.js 挂载，转交给共享 `ErrorPage` 展示。
 *
 * 失败语义：`reset` 只重挂载本分段，不清缓存、不代表请求成功；`error` 变化才重新记一次控制台日志。
 * 同构：`tasks/error.tsx`、`script/error.tsx`、`skills/error.tsx` 是同一份实现，改动时同步。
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
