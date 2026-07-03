/**
 * Stage capability catalog — the single owner of the atomic stage abilities a
 * scenario can compose. Every entry is a real page under /p/[projectId]/<id>;
 * admin configuration composes these, it can never invent new ones (new
 * capabilities ship as code: page + catalog entry here).
 *
 * Free of React/Node imports so both client components and server code can
 * import it.
 */

export type OverviewCountKey =
  | "chapters"
  | "scriptEpisodes"
  | "storyboards"
  | "canvases"
  | "assets"
  | "tasks";

export interface StageCapability {
  /** Route segment under /p/[projectId]/ — e.g. "novel". */
  id: string;
  /** Key into the i18n dictionary for the nav label. */
  labelKey: string;
  /** Lucide icon name; mapped to a component in the UI layer. */
  icon: string;
  /** Whether the docked AgentChatPanel appears by default when composed. */
  defaultPanel: boolean;
  /** Optional: a content count from /overview that marks this stage "started". */
  countKey?: OverviewCountKey;
}

export const STAGE_CAPABILITIES: StageCapability[] = [
  { id: "agent", labelKey: "agent", icon: "bot", defaultPanel: false },
  { id: "novel", labelKey: "novel", icon: "book-open", defaultPanel: true, countKey: "chapters" },
  {
    id: "script",
    labelKey: "script",
    icon: "scroll-text",
    defaultPanel: true,
    countKey: "scriptEpisodes",
  },
  {
    id: "production",
    labelKey: "production",
    icon: "clapperboard",
    defaultPanel: true,
    countKey: "storyboards",
  },
  {
    id: "canvas",
    labelKey: "canvas",
    icon: "layout-dashboard",
    defaultPanel: false,
    countKey: "canvases",
  },
  { id: "tasks", labelKey: "tasks", icon: "list-checks", defaultPanel: false, countKey: "tasks" },
  { id: "skills", labelKey: "skills", icon: "sparkles", defaultPanel: false },
  { id: "assets", labelKey: "assets", icon: "boxes", defaultPanel: false, countKey: "assets" },
];

export function findStageCapability(id: string): StageCapability | undefined {
  return STAGE_CAPABILITIES.find((stage) => stage.id === id);
}

export function isKnownStageId(id: string): boolean {
  return STAGE_CAPABILITIES.some((stage) => stage.id === id);
}
