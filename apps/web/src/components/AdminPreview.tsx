"use client";

/**
 * 管理员的「以普通用户预览」开关，渲染成侧栏里的一行普通导航项。
 *
 * 数据通道：身份读 `lib/client/currentUser` 的 `currentUser` 查询（唯一身份 owner），切换写
 * `POST /api/auth/preview`；本组件不自己建身份查询。写成功后调该 owner 的
 * `resetIdentityScopedCaches`，身份缓存被重置、其余用户态查询原地重取，角色投影立即生效。
 * 边界：开关行不是浮层，它参与侧栏自身滚动，因而盖不住退出登录等其它控件；预览态的样式与文案由
 * 本组件决定，身份数据一律来自 owner。
 * 状态集合：`canPreview` 为假时整行不渲染（返回 null）；提交中按钮禁用；失败在行下用 `role="alert"`
 * 显示 mutation 的错误消息。
 * 响应式：跟随侧栏行，无专有断点。动画：无（预览态只用颜色和图标区分）。
 * 不变量：被 `AdminPreview.test.tsx` 按源码文本扫描——必须引用身份 owner 的
 * `useCurrentUser` 与 `resetIdentityScopedCaches`，不得出现自行声明的身份查询键、清空查询缓存的
 * 调用或整页重载。
 */

import { api } from "@/lib/api";
import { resetIdentityScopedCaches, useCurrentUser } from "@/lib/client/currentUser";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";

/**
 * 侧栏里的预览开关行：点击把当前用户的 preview 取反。
 *
 * 非 `canPreview` 用户不渲染任何内容；提交期间禁用按钮防连点；失败信息显示在按钮下方。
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
