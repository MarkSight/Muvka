"use client";
import { api } from "@/lib/api";
import { resetIdentityScopedCaches, useCurrentUser } from "@/lib/client/currentUser";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";

/**
 * Admin's "preview as normal user" switch, embedded in the sidebar flow (D-002).
 * It renders as a regular sidebar row — never a floating overlay — so it cannot
 * cover the logout button or any other control, and it participates in the
 * sidebar's own scrolling.
 *
 * D-005/F-006: identity is read from the single `currentUser` owner, and a
 * successful toggle goes through that owner's invalidation protocol
 * (`resetIdentityScopedCaches`) instead of `queryClient.clear()` plus a full
 * page reload — the new role/preview projection is refetched in place.
 */
export function AdminPreview() {
  const { locale } = useI18n();
  const client = useQueryClient();
  const me = useCurrentUser();
  const toggle = useMutation({
    mutationFn: () =>
      api("/api/auth/preview", { method: "POST", json: { enabled: !me.data?.user?.preview } }),
    onSuccess: () => resetIdentityScopedCaches(client),
  });
  if (!me.data?.user?.canPreview) return null;
  const labels = {
    zh: ["普通用户预览", "退出用户预览"],
    en: ["Preview as user", "Exit user preview"],
    ja: ["一般ユーザー表示", "管理者表示に戻る"],
  };
  const previewing = Boolean(me.data.user.preview);
  return (
    <div className="space-y-1">
      <button
        type="button"
        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm ${
          previewing
            ? "bg-status-warning-soft text-status-warning-fg"
            : "text-fg-muted hover:text-fg"
        } disabled:opacity-50`}
        disabled={toggle.isPending}
        onClick={() => toggle.mutate()}
      >
        <span className={previewing ? "text-status-warning-fg" : "text-fg-subtle"}>
          {previewing ? "👁" : "👤"}
        </span>
        {labels[locale][previewing ? 1 : 0]}
        {previewing && (
          <span className="ml-auto text-10 uppercase tracking-wide text-status-warning-fg/70">
            preview
          </span>
        )}
      </button>
      {toggle.error && (
        <p role="alert" className="px-2 text-10 text-status-danger-fg">
          {toggle.error.message}
        </p>
      )}
    </div>
  );
}
