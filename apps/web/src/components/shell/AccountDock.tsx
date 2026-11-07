"use client";

/**
 * 账户入口：侧栏底部那个下拉里的全部内容——用户信息、预览模式、设置与登出——
 * 以及全局唯一持有 `SettingsModal` 的地方。
 *
 * 数据来源：共享身份查询 `useCurrentUser()`；登出后由 `clearCurrentUserCache` 与 `queryClient.clear()`
 * 清理缓存。本组件不自己请求用户资料。
 * 状态集合：加载中（骨架 + `<output aria-busy>`）、出错或未登录（一行提示）、已登录（触发器加下拉）。
 * 导航归属：项目列表页与项目工作区都不自己渲染设置弹窗，只挂 `<AccountDock />`，设置入口因此只有
 * 这一个；被 `apps/web/src/app/projectHomeSettings.test.ts` 按源码文本扫描，必须保留那条
 * `SettingsModal` 的 import、`setSettingsOpen(true)` 与 `<SettingsModal` 的字面写法。
 * 菜单行为：Esc 关闭并把焦点还给触发器，点击面板外关闭；`role="menu"` 只包设置与登出两项。
 * 语言与主题统一在设置通用中调整，账户面板不重复提供控件。窄侧栏下名称有最小宽度。
 */

import { AdminPreview } from "@/components/AdminPreview";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { clearCurrentUserCache, useCurrentUser } from "@/lib/client/currentUser";
import { type SettingsSection, subscribeOpenSettings } from "@/lib/client/openSettings";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { LogOut, Settings } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export function AccountDock({ projectId }: { projectId?: string }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { t } = useI18n();
  const { data: userData, isLoading, isError } = useCurrentUser();
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [initialSection, setInitialSection] = useState<SettingsSection | undefined>(undefined);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // 外部通过 openSettings 通道请求打开设置到指定分区（D-1403）；卸载时注销防泄漏。
  useEffect(() => {
    return subscribeOpenSettings((section) => {
      setInitialSection(section);
      setSettingsOpen(true);
    });
  }, []);

  const user = userData?.user ?? null;

  // 菜单开着时挂两个全局监听：Esc 关闭并把焦点还给触发器（键盘用户的回退路径），
  // 点击面板外关闭。都挂在 document 上，菜单关闭即摘掉。
  useEffect(() => {
    if (!menuOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [menuOpen]);

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* 服务端不可达也要把本地状态清掉 */
    }
    clearCurrentUserCache(queryClient);
    // 项目、会话与资产的查询键在页面之间是共用的；整体清空才能避免同一渲染进程里
    // 登出再登录后闪现上一个账号的缓存数据。
    queryClient.clear();
    router.replace("/login");
  };

  // 加载中：骨架占位
  if (isLoading) {
    return (
      // `<output>` 自带隐式 `status` 角色，读屏会把加载标签念出来；换成无角色的 `<div aria-label>`
      // 会撞 axe 的 `aria-prohibited-attr`（serious）。
      <output
        className="flex items-center gap-2 px-2 py-1.5"
        aria-busy="true"
        aria-label={t.accountLoading}
      >
        <div className="h-6 w-6 animate-pulse rounded-full bg-chip" />
        <div className="h-3 w-20 animate-pulse rounded-full bg-chip" />
      </output>
    );
  }

  // 出错或未登录：只留一行提示，不显示下拉
  if (isError || !user) {
    // 与菜单里的角色行同一对比度档位：zinc-500 在浅色主题 3.0:1、深色 3.65:1，都不够 AA；
    // zinc-400 在两种主题下都过 4.5:1。
    return <div className="px-2 text-12 text-fg-muted">{t.notSignedIn}</div>;
  }

  const initials = user.name?.slice(0, 2) ?? "??";
  return (
    <div>
      {/* 账户触发器：名字、角色、预览标记都标了 `data-rail-collapsible`，侧栏折叠时由 CSS 隐去 */}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className="flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-13 text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-expanded={menuOpen}
          // D-013：触发器打开的是账户菜单浮层，标 `aria-haspopup="menu"` 让辅助技术与首页 e2e 的
          // 触发器定位器都按菜单来识别它。
          aria-haspopup="menu"
          aria-label={t.account}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-chip text-12 font-medium text-fg-muted">
            {initials}
          </span>
          <span className="min-w-12 flex-1 truncate text-left" data-rail-collapsible>
            {user.name}
          </span>
          {user.role && user.role !== "user" && (
            <span className="text-10 uppercase text-fg-muted" data-rail-collapsible>
              {user.role}
            </span>
          )}
          {user.preview && (
            <span className="text-10 uppercase text-status-warning-fg" data-rail-collapsible>
              {t.previewMode}
            </span>
          )}
        </button>

        {/* 下拉面板 */}
        {menuOpen && (
          // 面板本身是定位容器，只有下面那块「动作」才是真正的 `role="menu"`：`menu` 只能拥有
          // menuitem/group 子节点，所以用户信息头与预览开关不能直接放在菜单里——套一层普通容器
          // 让它们留作面板内容。
          <div
            ref={menuRef}
            data-testid="account-popover"
            className="popover absolute bottom-full left-0 mb-1 w-56"
          >
            {/* 用户信息头 */}
            <div className="border-b border-line px-3 py-2">
              <p className="text-13 font-medium text-fg-heading">{user.name}</p>
              {/* zinc-500 只有 3.65:1；换 zinc-400，两种主题下都过 4.5:1。 */}
              <p className="text-12 text-fg-subtle">
                {user.role === "admin" ? t.admin : t.member}
                {user.preview ? ` (${t.previewMode})` : ""}
              </p>
            </div>

            <AdminPreview />

            <div role="menu" aria-label={t.accountMenu}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-13 text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
                role="menuitem"
                onClick={() => {
                  setInitialSection(undefined);
                  setSettingsOpen(true);
                  setMenuOpen(false);
                }}
              >
                <Settings size={15} aria-hidden="true" />
                {t.settings}
              </button>

              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-13 text-status-danger-fg hover:bg-status-danger-soft"
                role="menuitem"
                onClick={handleLogout}
              >
                <LogOut size={15} aria-hidden="true" />
                {t.logout ?? "Log out"}
              </button>
            </div>
          </div>
        )}
      </div>

      <SettingsModal
        projectId={projectId}
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          setInitialSection(undefined);
        }}
        initialSection={initialSection}
      />
    </div>
  );
}
