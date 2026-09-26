"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useEffect } from "react";

/**
 * 最外层错误边界：根布局 `app/layout.tsx` 自身抛错时，Next.js 渲染本组件。
 *
 * 出错的就是布局，所以布局里的 React 上下文（`I18nProvider`、`AppProviders`）都不可信：这里
 * 自己输出 `<html>`/`<body>`，文案与 `<html lang>` 都写死英文，也不用 `useI18n`。
 * 用户可见后果：整页变成 `ErrorPage` 卡片，重试调 `reset()` 重建整棵树，回首页与刷新按钮用
 * `ErrorPage` 的英文默认文案。
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/global-error
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global error:", error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <ErrorPage
          title="Something went wrong"
          message="An unexpected error occurred. Please try again or return to the home page."
          error={error}
          onRetry={() => reset()}
        />
      </body>
    </html>
  );
}
