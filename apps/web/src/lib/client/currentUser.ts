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
 * Remove the cached `["me"]` entry and optionally invalidate dependent queries.
 *
 * Call this after:
 * - Logout (D-006): clears the stale user snapshot so the login page shows
 *   the anonymous state immediately.
 * - Preview toggle (D-002/AdminPreview): the user's role/permissions change.
 * - Password change: the session token is re-issued.
 * - ID token refresh: the user profile may have changed.
 */
export function clearCurrentUserCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: ["me"] });
}
