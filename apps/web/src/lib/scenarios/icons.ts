/**
 * 图标名到 lucide 组件的映射：名字来自阶段目录（`catalog.ts`）与场景配置，管理端的图标选择器也直接
 * 列这张表的键，所以新增可选图标要同时加在这里。
 *
 * 边界：只为渲染做映射，不校验名字是否被某个阶段使用；查不到时的兜底见 {@link stageIcon}。
 */

import {
  BookOpen,
  Bot,
  Boxes,
  Clapperboard,
  Gamepad2,
  GitBranch,
  GraduationCap,
  Layers3,
  LayoutDashboard,
  ListChecks,
  type LucideIcon,
  Megaphone,
  PackageCheck,
  ScrollText,
  Sparkles,
} from "lucide-react";

/** 图标名 → 组件；键是配置数据里写的字符串。 */
export const STAGE_ICONS: Record<string, LucideIcon> = {
  "book-open": BookOpen,
  "scroll-text": ScrollText,
  clapperboard: Clapperboard,
  "layout-dashboard": LayoutDashboard,
  "list-checks": ListChecks,
  bot: Bot,
  sparkles: Sparkles,
  boxes: Boxes,
  "graduation-cap": GraduationCap,
  megaphone: Megaphone,
  "gamepad-2": Gamepad2,
  "git-branch": GitBranch,
  layers: Layers3,
  "package-check": PackageCheck,
};

/**
 * 按名字取图标组件。
 *
 * 名字没登记时返回 `Boxes` 兜底，不抛错——图标名来自配置数据，打错一个不该让整页渲染失败。
 */
export function stageIcon(name: string): LucideIcon {
  return STAGE_ICONS[name] ?? Boxes;
}
