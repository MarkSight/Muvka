/**
 * 批量下载归档的选择与命名：决定一条轨贡献哪个视频文件、以及它在压缩包里叫什么名字。
 *
 * 数据通道：归档路由读出项目内的轨与候选 → 本模块 → 路由逐条做真实路径与允许根校验后写入 ZIP。
 * 纯函数：不查库、不读文件、不解析请求；路径策略校验是路由的职责，不在这里做。
 *
 * 不变量：
 *   1. 取片规则：有选中候选就用它（且必须已成功并有文件），没选过时只在该轨恰好有一个成功候选时使用；
 *      其余情况（无候选、只有失败、多个未选中的成功候选）一律跳过，不猜——批量下载不能悄悄挑一条
 *      用户没批准过的成片；
 *   2. 跳过只计数、不报错：一个坏文件不该让整包下载失败；
 *   3. 媒体版本不可变（D-026）：只引用候选已冻结的文件路径，不复制字节、不改名源文件。
 */

/** 归档选择需要的一条轨。 */
export interface ArchiveTrackInput {
  id: string;
  /** 轨在分集内的排序值，0 起；归档名与排序都用它。 */
  order: number;
  /** null 表示用户还没选过成片。 */
  selectedCandidateId: string | null;
  state: string;
}

/** 一条候选视频的归档输入。 */
export interface ArchiveCandidateInput {
  id: string;
  trackId: string;
  /** 已落盘的媒体引用；null 表示没有可下载的文件。 */
  filePath: string | null;
  state: string;
  /** 创建时间，epoch 毫秒；当前不参与取片规则。 */
  createdAt?: number;
}

/** 压缩包里的一个条目：由哪个候选来、叫什么名字。 */
export interface ArchiveEntryPlan {
  trackId: string;
  candidateId: string;
  /** 已存储的媒体引用，仍待调用方解析并做路径策略校验。 */
  filePath: string;
  name: string;
}

/** 一次归档的选择结果。 */
export interface ArchivePlan {
  entries: ArchiveEntryPlan[];
  /** 没有可下载成片的轨；界面只报数量，不作为错误。 */
  skippedTrackIds: string[];
}

/** 可归档的媒体扩展名；不在其中的路径在命名时回退成 `.mp4`（只影响文件后缀，不改内容）。 */
const MEDIA_EXTENSIONS = /\.(mp4|webm|mov|m4v)$/i;

/** 取路径的扩展名并转小写；先去掉 query/hash，未知扩展名回退 `.mp4`。 */
function extensionOf(filePath: string): string {
  const withoutQuery = filePath.split(/[?#]/)[0] ?? filePath;
  const match = MEDIA_EXTENSIONS.exec(withoutQuery);
  return match ? match[0].toLowerCase() : ".mp4";
}

/**
 * 一条轨实际交付的成片：选中的候选，或从未选过时唯一的成功候选。
 *
 * 其余情况（没有候选、只有失败、有多个未选中的成功候选）返回 null 由调用方跳过，
 * 不猜测——批量下载不得挑一条用户没批准过的成片。
 */
export function resolveTrackTake(
  track: ArchiveTrackInput,
  candidates: ArchiveCandidateInput[],
): ArchiveCandidateInput | null {
  const mine = candidates.filter((candidate) => candidate.trackId === track.id);
  const chosen = track.selectedCandidateId
    ? mine.find((candidate) => candidate.id === track.selectedCandidateId)
    : undefined;
  if (chosen) return chosen.state === "succeeded" && chosen.filePath ? chosen : null;
  const finished = mine.filter(
    (candidate) => candidate.state === "succeeded" && !!candidate.filePath,
  );
  return finished.length === 1 ? (finished[0] as ArchiveCandidateInput) : null;
}

/**
 * 按轨的 `order` 升序排出归档条目。
 *
 * 名字是 `<episodeLabel>-<补零后的轨序号><扩展名>`，序号从 1 起、补零宽度取轨数与 2 的较大值，
 * 这样解压出的文件夹按文件名排序就等同于拍摄顺序，不用逐个打开看。
 */
export function planTrackArchive(input: {
  tracks: ArchiveTrackInput[];
  candidates: ArchiveCandidateInput[];
  episodeLabel: string;
}): ArchivePlan {
  const ordered = [...input.tracks].sort((a, b) => a.order - b.order);
  const width = Math.max(2, String(ordered.length).length);
  const entries: ArchiveEntryPlan[] = [];
  const skippedTrackIds: string[] = [];
  for (const track of ordered) {
    const take = resolveTrackTake(track, input.candidates);
    if (!take?.filePath) {
      skippedTrackIds.push(track.id);
      continue;
    }
    entries.push({
      trackId: track.id,
      candidateId: take.id,
      filePath: take.filePath,
      name: `${input.episodeLabel}-${String(track.order + 1).padStart(width, "0")}${extensionOf(take.filePath)}`,
    });
  }
  return { entries, skippedTrackIds };
}

/** 会被「下载选中项」按钮真正产出文件的轨 id；用于按钮上的数量与禁用判断。 */
export function downloadableTrackIds(
  tracks: ArchiveTrackInput[],
  candidates: ArchiveCandidateInput[],
): string[] {
  return tracks.filter((track) => !!resolveTrackTake(track, candidates)).map((track) => track.id);
}
