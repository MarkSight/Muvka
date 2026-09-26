"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect } from "react";

/**
 * 登录段的错误边界，只覆盖 `/login` 一个页面。
 *
 * 用户可见后果：登录表单被 `ErrorPage` 卡片取代，重试调 `reset()` 重新渲染该页；回首页、刷新、
 * 错误详情三个入口由 `ErrorPage` 提供。登录页是未认证入口，所以没有权限相关分支：能走到这里
 * 的都是渲染期异常。
 * 边界：`app/login` 下没有自己的 `layout.tsx`，所以同段布局的抛错不存在；根布局抛错由
 * `global-error.tsx` 兜底。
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
