"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * Agent 控制台段的错误边界，只替换 `/p/<projectId>/agent` 这一页的内容。
 *
 * 用户可见后果：控制台与右侧 rail 一起变成 `ErrorPage` 卡片，重试调 `reset()` 重新挂载该页
 * （会重新建立 `AgentConversation` 的流订阅）；项目侧栏与 Agent 侧面板由父段布局保留。
 * 这里能直接用 `useI18n`，因为 `I18nProvider` 在根布局，出错的是它下面的段。
 * 边界：不接同段的 `layout.tsx`（该段没有自己的布局）与项目布局的抛错；后者交给
 * `p/[projectId]/error.tsx`，再往上才是 `app/error.tsx`。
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
