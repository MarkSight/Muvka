"use client";

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { I18nProvider } from "@/lib/i18n/provider";
import { MediaSoundProvider } from "@/lib/mediaSound/provider";
import { ThemeProvider } from "@/lib/theme/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import { FeedbackProvider } from "./feedback/FeedbackProvider";

export function AppProviders({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            // Switching between views should reuse cached data instead of
            // refetching (and flashing a loading state) on every mount. Live
            // views opt into freshness with their own refetchInterval, and
            // mutations invalidate explicitly, so a longer staleTime is safe.
            staleTime: 5 * 60_000,
            // Keep cached pages around long enough that navigating back is
            // instant even after a detour.
            gcTime: 10 * 60_000,
            // Default (true): on mount, refetch only if the query is stale.
            // staleTime keeps fresh pages flash-free, while a query invalidated
            // while its page was unmounted (e.g. the agent wrote EP2 content
            // while you viewed EP1) refetches the moment you navigate back —
            // without this, an invalidated-but-cached query would never refresh.
            refetchOnMount: true,
            // Liveness comes from polling + invalidation, not focus — avoid a
            // refetch storm of every query each time the window regains focus.
            refetchOnWindowFocus: false,
          },
          mutations: {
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
              <FeedbackProvider>{children}</FeedbackProvider>
            </MediaSoundProvider>
          </I18nProvider>
        </ThemeProvider>
      </ErrorBoundary>
    </QueryClientProvider>
  );
}
