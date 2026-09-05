/**
 * Deterministic read-contract helpers for `read_project_state`.
 *
 * These exist to kill an entire class of "the agent misread the project state"
 * bugs (the kind where adaptation strategy is reported missing on one turn and
 * present on the next, or where already-created episodes look unwritten). The
 * fix is to stop making the model INFER readiness from raw rows and instead
 * return an explicit, unambiguous signal. Keeping the logic here (pure, no db)
 * makes the contract testable and stops it drifting when the readers change.
 */

/**
 * `extractState` on a script episode is the asset-extraction lifecycle, NOT a
 * signal of whether the script body has been written. The model previously read
 * `extractState: "idle"` and wrongly concluded "no script content". The episode
 * summary therefore omits the (heavy) content blob but adds an explicit
 * `hasContent` / `contentChars` so episode-record existence and shootable-script
 * existence can never be conflated again.
 */
export interface EpisodeSummaryInput {
  id: string;
  episode: number;
  name: string;
  extractState: string;
  version: number;
  updatedAt: number;
  /** Full script body; used only to derive hasContent, then dropped. */
  content: string;
}

export interface EpisodeSummary {
  id: string;
  episode: number;
  name: string;
  extractState: string;
  version: number;
  updatedAt: number;
  /** True when a shootable script body exists. Independent of extractState. */
  hasContent: boolean;
  contentChars: number;
}

export function summarizeEpisodeRow({ content, ...rest }: EpisodeSummaryInput): EpisodeSummary {
  const trimmed = (content ?? "").trim();
  return { ...rest, hasContent: trimmed.length > 0, contentChars: trimmed.length };
}

export function summarizeEpisodeRows(rows: EpisodeSummaryInput[]): EpisodeSummary[] {
  return rows.map(summarizeEpisodeRow);
}

/**
 * There is no standalone "strategy" script workspace — the adaptation strategy
 * (per-episode decisions, cuts, paywall beats) is embedded inside the skeleton.
 * When the model reads kind=strategy and gets nothing back, returning a bare
 * null is what made it announce "改编策略缺失". Point it at the skeleton instead.
 */
export const STRATEGY_EMBEDDED_NOTE =
  "改编策略不是独立工作区：分集决策、删减策略、付费卡点都内嵌在 skeleton 工作区中。" +
  "请读取 script_workspace kind=skeleton 查看，不要据此判断改编策略缺失。" +
  " (No standalone strategy workspace — the adaptation strategy is embedded in the skeleton; read kind=skeleton.)";

/**
 * Disambiguate an empty kind=strategy read.
 * @returns a note object when a skeleton exists (strategy lives there), else
 *          `null` meaning the caller should return its original empty result.
 */
export function strategyFallback(skeletonExists: boolean): { value: null; note: string } | null {
  return skeletonExists ? { value: null, note: STRATEGY_EMBEDDED_NOTE } : null;
}

/**
 * `read_project_state kind=tasks` used to return a project's ENTIRE task
 * history, unfiltered — every generation ever run, each row carrying its own
 * `payload` blob. That's unbounded: it grows for the life of the project and
 * never shrinks. On a real project with 66 accumulated tasks this produced a
 * single ~207KB tool result, and because the agent re-read it twice in the
 * same turn (polling for progress) that one tool result pair alone made up
 * ~415KB of a ~429KB, 181K-prompt-token model call — the dominant cost by
 * far, not the system prompt or any skill's injected instructions.
 *
 * The agent needs complete visibility into anything still in flight
 * (pending/running), but only recent history for anything already finished —
 * older terminal rows are unopenable by the agent's next action either way.
 * Trim to that instead of dumping the project's entire lifetime.
 */
export interface TaskRowForContextCap {
  state: string;
  createdAt: number;
}

/** How many most-recent finished (non-active) tasks stay visible past the active set. */
export const TASK_CONTEXT_RECENT_TERMINAL_CAP = 20;

export function capTaskRowsForAgentContext<T extends TaskRowForContextCap>(rows: T[]): T[] {
  const isActive = (row: T) => row.state === "pending" || row.state === "running";
  const active = rows.filter(isActive);
  const recentTerminal = rows
    .filter((row) => !isActive(row))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, TASK_CONTEXT_RECENT_TERMINAL_CAP);
  return [...active, ...recentTerminal].sort((a, b) => a.createdAt - b.createdAt);
}
