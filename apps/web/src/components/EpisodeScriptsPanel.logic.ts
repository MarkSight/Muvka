/**
 * 剧集编辑器的 React key：`{id}-{version}`。
 *
 * 只由 id 与版本号决定，内容不参与——版本没变（只是本地草稿在改）就不重建编辑器，正在输入的内容不会被
 * 冲掉；版本变了（保存成功或外部改写）才换 key 重建并重新读取内容。`EpisodeScriptsPanel.test.ts` 锁定
 * 这个形状。
 */
export function episodeEditorKey(episode: { id: string; version: number }): string {
  return `${episode.id}-${episode.version}`;
}

/** 本面板关心的任务行字段：`TaskRow` 的子集，便于测试直接构造。 */
export interface EpisodeScriptTaskRow {
  id: string;
  type: string;
  state: string;
  payload?: Record<string, unknown>;
  startTime?: number | null;
  createdAt?: number;
}

/** 分集剧本生成任务：`creative_document_generation` 且 `payload.target === "episode_script"`。 */
function isEpisodeScriptTask(task: EpisodeScriptTaskRow): boolean {
  return task.type === "creative_document_generation" && task.payload?.target === "episode_script";
}

function isActiveState(state: string): boolean {
  return state === "pending" || state === "running";
}

/** 当前仍在排队或运行的分集剧本任务；有多条时取最早创建的那条（先到先得，取消入口指向它）。 */
export function activeEpisodeScriptTask(
  tasks: readonly EpisodeScriptTaskRow[],
): EpisodeScriptTaskRow | null {
  const active = tasks.filter((task) => isEpisodeScriptTask(task) && isActiveState(task.state));
  active.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return active[0] ?? null;
}

/**
 * 相对上一轮活动任务集合，这一轮有没有分集剧本任务离开活动态（成功、失败、取消或消失）。
 *
 * 剧集列表只在含活动行时才轮询，而新生成的集在列表里还没有行，所以靠任务查询兜底：返回
 * `finished` 时调用方失效 episodes 查询，`activeIds` 存给下一轮比较。
 */
export function diffEpisodeScriptTasks(
  previousActiveIds: ReadonlySet<string>,
  tasks: readonly EpisodeScriptTaskRow[],
): { finished: boolean; activeIds: Set<string> } {
  const activeIds = new Set<string>();
  for (const task of tasks) {
    if (isEpisodeScriptTask(task) && isActiveState(task.state)) activeIds.add(task.id);
  }
  const finished = [...previousActiveIds].some((id) => !activeIds.has(id));
  return { finished, activeIds };
}

/**
 * 已用时的显示串：`m:ss`，满一小时为 `h:mm:ss`；负数与非有限值按 0 处理。
 * 起点用开始时间，没开始（排队）时退回创建时间，由调用方决定。
 */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  return `${minutes}:${ss}`;
}

/** 已有集数是否已达项目总集数；总集数未知（null / 非正）时不限制。 */
export function isEpisodeLimitReached(existing: number, total: number | null | undefined): boolean {
  return typeof total === "number" && Number.isInteger(total) && total > 0 && existing >= total;
}
