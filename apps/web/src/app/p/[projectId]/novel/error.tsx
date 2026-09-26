"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 小说段的错误边界，只替换 `/p/<projectId>/novel` 这一页的内容。
 *
 * 用户可见后果：设定、圣经、章节与事件几块一起变成 `ErrorPage` 卡片，重试调 `reset()` 重新挂载
 * 该页（对话里的编辑状态随之丢失，长文本以数据库为准）；项目侧栏与 Agent 侧面板由父段布局保留。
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
