"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 画布段的错误边界，只替换 `/p/<projectId>/canvas` 这一页的内容。
 *
 * 用户可见后果：画布与片段选择栏一起变成 `ErrorPage` 卡片，重试调 `reset()` 重新挂载该页
 * （会重建 `InfiniteCanvas` 的视口与选中状态）；项目侧栏、Agent 侧面板由父段布局保留，
 * 可以直接切到别的 stage。
 * 边界：项目布局自身抛错由 `p/[projectId]/error.tsx` 接，再往上才是 `app/error.tsx`。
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
