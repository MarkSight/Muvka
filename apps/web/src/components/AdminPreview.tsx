"use client";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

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
  return (
    <div className="text-xs">
      <button
        type="button"
        className={`btn ${me.data.user.preview ? "text-amber-300" : ""}`}
        disabled={toggle.isPending}
        onClick={() => toggle.mutate()}
      >
        {labels[locale][me.data.user.preview ? 1 : 0]}
      </button>
      {toggle.error && <p role="alert">{toggle.error.message}</p>}
    </div>
  );
}
