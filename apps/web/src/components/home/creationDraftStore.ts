/**
 * 首页 composer 的草稿存储：未发送的 prompt 与参考图按会话各存一份，
 * 切换会话、刷新页面或关掉标签页都不丢，从 rail 重开会话时恢复离开时的样子。
 *
 * 数据通道：`CreationHomeShell`（草稿状态 owner，唯一调用方）→ 本模块 → `localStorage`；
 * 读回的列表供 rail 标记哪些会话有草稿。
 *
 * 边界：本模块不持有模块级可变状态，也不订阅任何东西——每次调用都按传入的 `storage`
 * 与 `userId` 重读整表、写回整表；用户隔离只靠调用方给的 `userId`，本模块不鉴权。
 * 草稿是 viewer 自己的方便，不是事实来源：参考图存的是服务端 id，提交时 API 会重新校验。
 *
 * 不变量：
 *   1. 存储键是 `${DRAFT_STORAGE_PREFIX}${userId}`，一个用户一份 JSON map，map 键即槽位。
 *      前缀里的 `v1` 是结构版本，改结构换版本号，旧键留给后续清理任务。
 *   2. 槽位要么是 `NEW_SESSION_DRAFT`（未提交的新会话），要么是 thread id，两者不会互相覆盖。
 *   3. 每次读取都逐条校验，坏条目直接丢，composer 不因坏数据或存储异常崩。
 *   4. 保存是「读-改-整表写」，没有跨标签页锁：两个标签页同时保存时后写者赢，
 *      它写出的是自己读到的那份表，可能盖掉另一页刚写的槽位。
 */

import type { CreationScopeSelection, GenerationRecipe } from "@markartland/shared";

/** `localStorage` 键前缀；末尾的 `v1` 是存储结构版本，改结构时换版本号而不是原地改。 */
export const DRAFT_STORAGE_PREFIX = "mal.creation.drafts.v1:";
/** 未提交的新会话使用的固定槽位名；真实会话用 thread id 作槽位。 */
export const NEW_SESSION_DRAFT = "new";
/** 草稿数量上限；写入时按 `updatedAt` 淘汰超出的最旧草稿。 */
export const MAX_DRAFTS = 40;

/** 一条已保存的草稿：某个槽位的 composer 内容、归属 scope 与保存时间。 */
export interface StoredDraft {
  /** 槽位：thread id，或未提交新会话的 `NEW_SESSION_DRAFT`。 */
  slot: string;
  recipe: GenerationRecipe;
  scope: CreationScopeSelection;
  /** 最近一次保存的毫秒时间戳（`Date.now()` 口径），列表排序与淘汰都按它。 */
  updatedAt: number;
}

/** 槽位 → 草稿；整个 map 序列化后写进一个 `localStorage` 键。 */
type DraftMap = Record<string, StoredDraft>;

/**
 * 把可空的 thread id 归一到槽位：`null`（未提交的新会话）映射为 `NEW_SESSION_DRAFT`。
 */
export function draftSlot(threadId: string | null): string {
  return threadId ?? NEW_SESSION_DRAFT;
}

/**
 * 草稿是否值得保留：prompt 里要有真正的文字（任意语言的字母或数字）。
 * 只有空白、标点或参考图的卡片在创作者看来就是空的，不存储；旧版本存过的也不再列出。
 */
export function isMeaningfulDraft(recipe: GenerationRecipe): boolean {
  return /[\p{L}\p{N}]/u.test(recipe.prompt.text);
}

/**
 * 校验一条持久化数据是否还是当前版本的草稿。
 *
 * 只做形状检查（字段类型、`modality`、`scope.kind` 取值域），不校验内容是否为空；
 * 旧版本或被手改过的数据在这里被挡下，避免后面按草稿结构取值时抛错。
 */
function looksLikeDraft(value: unknown): value is StoredDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Partial<StoredDraft>;
  const recipe = draft.recipe as Partial<GenerationRecipe> | undefined;
  return (
    typeof draft.slot === "string" &&
    typeof draft.updatedAt === "number" &&
    !!recipe &&
    (recipe.modality === "image" || recipe.modality === "video") &&
    typeof recipe.prompt?.text === "string" &&
    Array.isArray(recipe.inputs) &&
    !!draft.scope &&
    (draft.scope.kind === "private" || draft.scope.kind === "project")
  );
}

/**
 * 读取并过滤整张草稿表。
 *
 * `storage` 为 `undefined`（未挂载的 SSR 渲染）、键不存在、JSON 解析失败、
 * 或整表不是对象时都返回空表；键与草稿自带的 `slot` 不一致的条目按坏数据丢弃。
 */
function readMap(storage: Storage | undefined, userId: string): DraftMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(`${DRAFT_STORAGE_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map: DraftMap = {};
    for (const [slot, value] of Object.entries(parsed)) {
      if (looksLikeDraft(value) && value.slot === slot && isMeaningfulDraft(value.recipe)) {
        map[slot] = value;
      }
    }
    return map;
  } catch {
    return {};
  }
}

/**
 * 写回整张草稿表；空表删除整个键（不留空对象），非空时覆盖写入。
 *
 * 配额满或隐私模式抛错时静默放弃：这轮草稿没落盘，但 composer 不能因此失败。
 */
function writeMap(storage: Storage | undefined, userId: string, map: DraftMap): void {
  if (!storage) return;
  try {
    const key = `${DRAFT_STORAGE_PREFIX}${userId}`;
    if (Object.keys(map).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(map));
  } catch {
    // 配额满或隐私模式：这轮草稿不落盘。
  }
}

/** 该用户的全部草稿，按最近编辑时间倒序（`updatedAt` 相同时顺序不保证）。 */
export function listDrafts(storage: Storage | undefined, userId: string): StoredDraft[] {
  return Object.values(readMap(storage, userId)).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 读一个槽位的草稿；`null` 表示该槽位没有可用草稿（不存在、被当成坏数据丢弃或本来就没写过），
 * 不代表读写出错。
 */
export function readDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
): StoredDraft | null {
  return readMap(storage, userId)[draftSlot(threadId)] ?? null;
}

/**
 * 保存一个槽位的草稿：`isMeaningfulDraft` 为假时删掉该槽位（用户清空后不留旧内容），
 * 为真时覆盖写入并按 `MAX_DRAFTS` 淘汰最旧的。
 *
 * `now` 由调用方注入（默认当前时间），测试用它固定排序；同一槽位重复保存是幂等的覆盖。
 */
export function saveDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
  recipe: GenerationRecipe,
  scope: CreationScopeSelection,
  now: number = Date.now(),
): void {
  const map = readMap(storage, userId);
  const slot = draftSlot(threadId);
  if (!isMeaningfulDraft(recipe)) {
    if (!(slot in map)) return;
    delete map[slot];
    writeMap(storage, userId, map);
    return;
  }
  map[slot] = { slot, recipe, scope, updatedAt: now };
  const kept = Object.values(map)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_DRAFTS);
  writeMap(storage, userId, Object.fromEntries(kept.map((draft) => [draft.slot, draft])));
}

/**
 * 删除一个槽位的草稿（会话被删除、草稿被提交或被用户丢弃时调用）；槽位不存在时不动存储。
 */
export function removeDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
): void {
  const map = readMap(storage, userId);
  const slot = draftSlot(threadId);
  if (!(slot in map)) return;
  delete map[slot];
  writeMap(storage, userId, map);
}
