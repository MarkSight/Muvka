"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 项目工作区段的错误边界：`p/[projectId]/layout.tsx` 之下、且自己没有 `error.tsx` 的页面
 * （`branch_map`、`create`、`delivery` 等）出错时用它替换内容。
 *
 * 用户可见后果：出错的内容区变成 `ErrorPage` 卡片，项目侧栏与 Agent 侧面板由布局保留，可以
 * 直接切到别的 stage；重试调 `reset()` 只重渲染出错的那一段。
 * 边界：项目布局自身抛错不经过这里（布局是本边界的父级），交给 `app/error.tsx`；agent、assets、
 * canvas、novel、production 等段各有自己的 `error.tsx`，它们的错误也不会上浮到这里。
 * 副作用：错误对象变化时向控制台打印一次。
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
