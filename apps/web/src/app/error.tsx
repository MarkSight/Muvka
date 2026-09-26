"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 根布局之下的错误边界：任一段在客户端渲染或提交时抛错，Next.js 用它替换该段内容。
 *
 * 用户可见后果：出错的那一段变成 `ErrorPage` 卡片，重试按钮调 `reset()` 重新渲染该段，
 * 另有回首页、刷新页面和可展开的错误详情（`t.error_details`）三个入口。这个文件嵌在
 * `AppProviders` 里，所以能直接用 `useI18n`。
 * 边界：根布局自身抛错不经过这里，由 `global-error.tsx` 兜底；更近的段（如 `p/[projectId]`）
 * 有各自的 `error.tsx`，那里的错误不会冒泡到本文件。
 * 副作用：错误对象变化时向控制台打印一次；`error.digest` 是服务端生成的摘要，用来在服务端
 * 日志里对齐同一次错误。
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
