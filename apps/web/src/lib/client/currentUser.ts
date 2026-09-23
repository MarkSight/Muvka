/**
 * T-E01-F02-002: Single authoritative current-user owner (D-005/D-006/D-016).
 *
 * All consumers MUST query the current user through this module's query key
 * `["me"]` and `CurrentUserDto`. Old narrow inline `me` types are being
 * replaced by D-016 consolidation.
 */

import { type QueryClient, useQuery } from "@tanstack/react-query";

/**
 * CurrentUserDto — complete user profile from /api/auth/me.
 *
 * Covers every field consumed across the app: homepage (id/name), project page
 * (id/name), settings (id/name/locale/role), usage (role), and admin preview
 * (canPreview/preview).
 */
export interface CurrentUserDto {
  id: string;
  name: string;
  locale: string;
  role: string;
  canPreview: boolean;
  preview: boolean;
}

/** Shape returned by /api/auth/me. */
export interface CurrentUserResponse {
  user: CurrentUserDto | null;
}

/**
 * Query options factory for the current user.
 *
 * Unique query key `["me"]` ensures a single cache entry shared by every
 * consumer. When the server returns 401 (anonymous / expired session) the
 * query resolves to `{ user: null }` instead of throwing.
 */
export function currentUserQueryOptions(): {
  queryKey: string[];
  queryFn: () => Promise<CurrentUserResponse>;
} {
  return {
    queryKey: ["me"],
    queryFn: async (): Promise<CurrentUserResponse> => {
      const res = await fetch("/api/auth/me");
      if (res.status === 401) return { user: null };
      if (!res.ok) throw new Error(`me_failed_${res.status}`);
      return res.json() as Promise<CurrentUserResponse>;
    },
  };
}

/**
 * React hook — convenience wrapper over `currentUserQueryOptions()`.
 *
 * Usage:
 * ```tsx
 * const { data, isLoading, error } = useCurrentUser();
 * ```
 */
export function useCurrentUser() {
  return useQuery(currentUserQueryOptions());
}

/**
 * Remove the cached `["me"]` entry without refetching it.
 *
 * Call this after:
 * - Logout (D-006): clears the stale user snapshot so the login page shows
 *   the anonymous state immediately.
 * - Password change: the session token is re-issued.
 * - ID token refresh: the user profile may have changed.
 *
 * For an in-place identity change that must also refresh dependent queries
 * (the admin preview toggle), use `resetIdentityScopedCaches` instead.
 */
export function clearCurrentUserCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: ["me"] });
}

/**
 * Preview-toggle invalidation protocol (D-005/F-006).
 *
 * Switching the admin preview — and any other identity-wide change — re-projects
 * the server-side user (role, preview) and therefore every user-scoped read
 * model. Consumers must go through this owner instead of `queryClient.clear()`
 * plus `window.location.reload()`:
 *
 * - the identity entry is RESET, so a stale role/preview can never be read and
 *   the active identity observer refetches in place;
 * - every other cached query is invalidated, so mounted user-scoped queries
 *   (projects, sessions, usage, …) refetch with the new projection while
 *   keeping their last data visible.
 */
export function resetIdentityScopedCaches(queryClient: QueryClient): Promise<void> {
  const identity = queryClient.resetQueries({ queryKey: ["me"] });
  const dependents = queryClient.invalidateQueries();
  return Promise.all([identity, dependents]).then(() => undefined);
}
