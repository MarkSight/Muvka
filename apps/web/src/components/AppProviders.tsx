"use client";

/**
 * 应用根部的 provider 组合与 React Query 默认策略的唯一 owner。
 *
 * 数据通道：本文件不发请求；这里的默认项决定所有查询的重取节奏，mutation 失败统一走
 * `useFeedbackStore`（合并到同一条反馈，避免连点报错刷屏）。
 * 边界：身份切换造成的缓存失效归 `lib/client/currentUser` 的 `resetIdentityScopedCaches`，
 * 各域的实时性（`refetchInterval`）与失效时机归各自的查询 owner，本文件只给默认值。
 * 状态集合：只渲染 provider 树，没有 loading / empty / error 分支；渲染错误由 `ErrorBoundary`
 * 兜底，接口错误由下面的默认 `onError` 上报。
 * 响应式：无。动画：无。
 * 不变量：被 `progressiveLoading.test.ts` 按源码文本扫描——`refetchOnMount` 必须保持默认（true），
 * 不得改成关闭：离开页面期间被失效的查询，返回时得靠挂载重取才会刷新。
 */

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { I18nProvider } from "@/lib/i18n/provider";
import { MediaSoundProvider } from "@/lib/mediaSound/provider";
import { ThemeProvider } from "@/lib/theme/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import { FeedbackProvider } from "./feedback/FeedbackProvider";
import { StudioMotionProvider } from "./shell/StudioMotion";

/**
 * 应用根部的 provider 组合。
 *
 * 顺序有意义：`ErrorBoundary` 在主题与 i18n 之外，它的兜底 UI 只能用 props 传入的文案（默认英文），
 * 不能调 `useI18n`；`FeedbackProvider` 在最内层，保证其下挂载的页面都能拿到 `useFeedback`。
 */
export function AppProviders({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            // 视图之间来回切应复用缓存，不要每次挂载都重取、闪一次加载态。需要实时性的视图各自
            // 声明 `refetchInterval`，写操作显式失效缓存，所以 staleTime 放长是安全的。
            staleTime: 5 * 60_000,
            // 缓存页保留久一点，绕路一圈回来还是瞬开。
            gcTime: 10 * 60_000,
            // 保持默认 true：挂载时只重取已过期的查询。staleTime 让新鲜页面不闪，而「页面卸载期间
            // 被失效」的查询（例如在看 EP1 时 Agent 写了 EP2）会在返回时立刻重取；若关掉，
            // 已失效但有缓存的查询会一直不刷新。
            refetchOnMount: true,
            // 实时性靠轮询与失效推送，不靠窗口焦点，否则每次切回窗口都会把全部查询重取一遍。
            refetchOnWindowFocus: false,
          },
          mutations: {
            // 兜底错误上报：非 Error 的抛出值（字符串等）按原样显示，未知类型给通用文案。
            // 合并键固定，连续失败只留一条反馈。
            onError: (error) => {
              const message =
                error instanceof Error
                  ? error.message
                  : typeof error === "string"
                    ? error
                    : "An unexpected error occurred";
              console.error("[mutation]", message);
              useFeedbackStore.getState().notify({
                tone: "error",
                message,
                mergeKey: "mutation-error",
              });
            },
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <ThemeProvider>
          <I18nProvider>
            <MediaSoundProvider>
              <StudioMotionProvider>
                <FeedbackProvider>{children}</FeedbackProvider>
              </StudioMotionProvider>
            </MediaSoundProvider>
          </I18nProvider>
        </ThemeProvider>
      </ErrorBoundary>
    </QueryClientProvider>
  );
}
