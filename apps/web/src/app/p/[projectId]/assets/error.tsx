"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 资产库段的错误边界，只替换 `/p/<projectId>/assets` 这一页的内容。
 *
 * 用户可见后果：标签页、筛选栏与资产网格一起变成 `ErrorPage` 卡片，重试调 `reset()` 重新挂载
 * 该页（已填的筛选与勾选状态随之丢失，因为都放在本页的 `useState` 里）。项目侧栏、Agent 侧面板
 * 由父段布局保留，可以切到别的 stage 继续操作。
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
