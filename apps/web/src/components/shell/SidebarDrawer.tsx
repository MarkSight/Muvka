"use client";

/**
 * 窄屏侧栏抽屉宿主：把 `AppSidebar` 包起来，< 768px 时收成抽屉，否则原样透传。
 *
 * 状态集合：桌面宽度只渲染 `children`（不加任何包装，布局不变）；窄屏渲染固定页头（汉堡按钮）、
 * 默认关闭的抽屉与遮罩。打开后 Esc、点遮罩、`resetKey` 变化（路由切换）都会关闭，关闭时焦点回到
 * 汉堡按钮。断点判定归 `sidebarCollapse.ts`（`useIsDrawerViewport`），本组件不自带阈值。
 * 响应式：页头 `fixed` 高 `h-11`，宿主布局需在窄屏给正文留出同高的顶部空间；抽屉 `fixed` 贴左，
 * 宽度由 `AppSidebar` 自己决定（`w-52`），最大不超过视口的 85%。
 * 汉堡按钮必须 `p-0`：`.btn-ghost` 自带左右 1rem 内边距，32px 方按钮的内容区会被压成 0，图标塌缩不可见。
 * 使用约定：包进来的 `AppSidebar` 应传 `collapsible={false}`（抽屉永远显示完整列表）。
 */

import { useModalDialog } from "@/components/useModalDialog";
import { useI18n } from "@/lib/i18n/provider";
import { Menu, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useIsDrawerViewport } from "./sidebarCollapse";

export function SidebarDrawer({
  children,
  resetKey,
  label,
}: {
  children: ReactNode;
  /** 变化时关闭抽屉，宿主传当前路径即可：点导航项跳转后不必再手动收起。 */
  resetKey?: string;
  label?: string;
}) {
  const { t } = useI18n();
  const narrow = useIsDrawerViewport();
  const [open, setOpen] = useState(false);
  const visible = narrow && open;
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useModalDialog(visible, () => setOpen(false), closeRef);

  // resetKey 只作触发器：路径变了就收起
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey 是有意的触发依赖
  useEffect(() => {
    setOpen(false);
  }, [resetKey]);

  // 宽度回到桌面时丢弃打开状态，下次再变窄不会一上来就是开着的
  useEffect(() => {
    if (!narrow) setOpen(false);
  }, [narrow]);

  if (!narrow) return <>{children}</>;

  return (
    <>
      <header className="studio-mobile-bar fixed inset-x-0 top-0 z-30 flex h-11 items-center gap-2 border-b border-line bg-panel px-2">
        <button
          type="button"
          className="btn-ghost inline-flex h-8 w-8 items-center justify-center p-0"
          data-testid="sidebar-drawer-toggle"
          aria-label={t.shellDrawerOpen}
          title={t.shellDrawerOpen}
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <Menu size={18} className="shrink-0" aria-hidden="true" />
        </button>
        <span className="truncate text-14 font-medium">{label || t.appName}</span>
      </header>
      {visible && (
        <dialog ref={panelRef} className="studio-mobile-drawer" aria-label={t.shellDrawerOpen}>
          <button
            type="button"
            tabIndex={-1}
            aria-label={t.shellDrawerClose}
            className="absolute inset-0 h-full w-full"
            data-testid="sidebar-drawer-scrim"
            onClick={() => setOpen(false)}
          />
          <div className="studio-mobile-drawer-panel">
            {children}
            <button
              ref={closeRef}
              type="button"
              className="studio-drawer-close"
              aria-label={t.shellDrawerClose}
              onClick={() => setOpen(false)}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
