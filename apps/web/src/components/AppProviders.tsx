"use client";

import { I18nProvider } from "@/lib/i18n/provider";
import { ThemeProvider } from "@/lib/theme/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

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
            // Liveness comes from polling + invalidation, not focus — avoid a
            // refetch storm of every query each time the window regains focus.
            refetchOnMount: false,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <I18nProvider>{children}</I18nProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
