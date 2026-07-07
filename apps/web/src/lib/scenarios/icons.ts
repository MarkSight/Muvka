import {
  BookOpen,
  Bot,
  Boxes,
  Clapperboard,
  GraduationCap,
  Gamepad2,
  LayoutDashboard,
  ListChecks,
  type LucideIcon,
  Megaphone,
  ScrollText,
  Sparkles,
} from "lucide-react";

/** Maps the icon names used in the scenario registry to lucide components. */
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
};

export function stageIcon(name: string): LucideIcon {
  return STAGE_ICONS[name] ?? Boxes;
}
