"use client";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

/**
 * Admin's "preview as normal user" switch, embedded in the sidebar flow (D-002).
 * It renders as a regular sidebar row — never a floating overlay — so it cannot
 * cover the logout button or any other control, and it participates in the
 * sidebar's own scrolling.
 */
export function AdminPreview() {
  const { locale } = useI18n();
  const client = useQueryClient();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () =>
      api<{ user: { canPreview?: boolean; preview?: boolean } | null }>("/api/auth/me"),
  });
  const toggle = useMutation({
    mutationFn: () =>
      api("/api/auth/preview", { method: "POST", json: { enabled: !me.data?.user?.preview } }),
    onSuccess: () => {
      client.clear();
      window.location.reload();
    },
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
        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${
          previewing
            ? "bg-amber-500/10 text-amber-300"
            : "text-zinc-400 hover:text-zinc-200"
        } disabled:opacity-50`}
        disabled={toggle.isPending}
        onClick={() => toggle.mutate()}
      >
        <span className={previewing ? "text-amber-300" : "text-zinc-500"}>
          {previewing ? "👁" : "👤"}
        </span>
        {labels[locale][previewing ? 1 : 0]}
        {previewing && (
          <span className="ml-auto text-[10px] uppercase tracking-wide text-amber-400/70">
            preview
          </span>
        )}
      </button>
      {toggle.error && (
        <p role="alert" className="px-2 text-[10px] text-red-400">
          {toggle.error.message}
        </p>
      )}
    </div>
  );
}
