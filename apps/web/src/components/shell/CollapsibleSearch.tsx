"use client";

/**
 * AppSidebar 搜索插槽的折叠适配层：折叠态渲染图标按钮，展开态原样渲染调用方的输入框。
 *
 * 边界：不碰搜索内容与搜索状态；`label` 同时当按钮的 `aria-label` 与 `title`，所以要在宿主那里
 * 传当前页面语境下的文案（例如「搜索项目」）。
 * 焦点：折叠态点图标 → 先展开侧栏 → 字段回到 DOM 后自动聚焦，宿主不需要自己处理。
 */

import { Search } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useSidebarSlot } from "./sidebarCollapse";

/**
 * 搜索插槽的两种形态：`children` 是展开态的完整字段，折叠态只给一个图标按钮。
 * 折叠态下输入框不在 DOM 里，所以不能点击时立刻聚焦——`focusPending` 记下「展开完成后要聚焦」，
 * 由 effect 在 `collapsed` 变回 false 后执行。
 */
export function CollapsibleSearch({ label, children }: { label: string; children: ReactNode }) {
  const { collapsed, expand } = useSidebarSlot();
  // 等待展开完成再聚焦的标记；展开后置回 false，避免后续折叠/展开重复抢焦点。
  const [focusPending, setFocusPending] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  // 只在展开且有待处理的聚焦请求时动手；`querySelector` 找的是插槽内容里的第一个 input。
  useEffect(() => {
    if (collapsed || !focusPending) return;
    wrapperRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    setFocusPending(false);
  }, [collapsed, focusPending]);

  if (collapsed) {
    return (
      <button
        type="button"
        className="sidebar-item btn-ghost min-h-11 w-full justify-center px-0"
        aria-label={label}
        title={label}
        onClick={() => {
          setFocusPending(true);
          expand();
        }}
      >
        <Search size={16} aria-hidden="true" />
      </button>
    );
  }
  return <div ref={wrapperRef}>{children}</div>;
}
