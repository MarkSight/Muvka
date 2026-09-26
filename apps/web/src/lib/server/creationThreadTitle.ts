/**
 * 会话自动命名：在首次提交时把原始提示词变成一条短标题，填 D-005 的 auto-title 槽。
 *
 * 两级，都是尽力而为，永不覆盖用户标题：
 * 1. 同步启发式（`deriveAutoTitle`）在提交事务路径里跑——多数生成提示词剥掉 composer 噪音
 *    （资产 mention、hex 片段）后本身就是好标题。
 * 2. 启发式找不到可用主题时（例如提示词只有 `#94e1`），generations 路由 fire-and-forget 排本模块：
 *    一次小文本模型调用把原始提示词变成短标题，只填仍为空的 auto 槽。
 *
 * 写入以「titleSource 是 auto 且 title 为空」为守卫：期间发生的重命名（titleSource 变成 user）或
 * 并发提交的启发式标题永远赢过异步结果。
 * 边界：只填 auto 槽；不建会话、不改用户标题、不扣积分（该系统调用按不收费处理）。
 */

import type { LlmClient } from "@markartland/agent";
import { type MarkArtLandDb, creationScopes, creationThreads, projects } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import {
  type ResolvedText,
  buildRecordingLlmClient,
  encodeModelRef,
  resolveTextLlmForOwner,
} from "./llm";

/**
 * 会话自动命名：在首次提交时把原始提示词变成一条短标题，填 D-005 的 auto-title 槽。
 *
 * 两级，都是尽力而为，永不覆盖用户标题：
 * 1. 同步启发式（`deriveAutoTitle`）在提交事务路径里跑——多数生成提示词剥掉 composer 噪音
 *    （资产 mention、hex 片段）后本身就是好标题。
 * 2. 启发式找不到可用主题时（例如提示词只有 `#94e1`），generations 路由 fire-and-forget 排本模块：
 *    一次小文本模型调用把原始提示词变成短标题，只填仍为空的 auto 槽。
 *
 * 写入以「titleSource 是 auto 且 title 为空」为守卫：期间发生的重命名（titleSource 变成 user）或
 * 并发提交的启发式标题永远赢过异步结果。
 * 边界：只填 auto 槽；不建会话、不改用户标题、不扣积分（该系统调用按不收费处理）。
 */

/** 命名模型能看到的原始提示词长度上限，单位字符；配方里的提示词本身可到 20000 字符（`GenerationRecipeSchema`），超出的截掉。 */
const TITLE_PROMPT_BUDGET = 600;

/**
 * 命名用的固定系统提示词：只依赖这段文本，不嵌入项目标题、风格、当前任务或模型选择，
 * 所以同一个模型在任何会话里的命名行为一致。
 */
const TITLE_SYSTEM_PROMPT = [
  "你是生成会话的命名助手。根据用户给出的生成提示词，起一个简短、具体、可读的会话标题：",
  "- 使用提示词的主要内容语言（中文提示词输出中文标题）",
  "- 中文不超过 16 个字，英文不超过 8 个单词",
  "- 直接输出标题本身：不要引号、句号、前缀或任何解释",
  "- 若提示词很短或没有明确主题（如颜色值、单词、符号），根据其用途起一个简洁的标题",
].join("\n");

/** 命名依赖：路由给出的原始提示词，以及可选的脚本化 LLM 客户端。 */
export interface ThreadTitleGenerationDeps {
  /** 路由归一化后的首提提示词原文。 */
  promptText: string;
  /** 测试替身：给了就完全接管模型解析，不再查用户的连接。 */
  llm?: LlmClient;
}

/** 剥掉模型可能给标题加的前缀/引号/句末标点，再截断：取第一行非空文本，去掉「标题：」前缀与首尾引号标点，最多 80 字符。 */
function sanitizeLlmTitle(raw: string): string {
  const firstLine = raw
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  const unlabeled = firstLine.replace(/^标题\s*[:：]\s*/, "");
  const stripped = unlabeled
    .replace(/^["'“”「『《]+/, "")
    .replace(/["'“”」』》。.,，]+$/, "")
    .trim();
  return stripped.slice(0, 80);
}

/**
 * 为 auto 槽仍为空的会话生成并写入标题。
 *
 * 模型解析走会话所有者自己的连接（个人优先、系统兜底，与所有文本调用同一隔离口径），但绝不扣积分：
 * 命名是系统便利功能，记录客户端用空 projectId 表示系统内部、不收费。
 * 前置：会话未删除、titleSource 仍是 auto、标题仍为空——任一不满足直接返回。
 * 失败语义：没有可用文本模型时保留未命名占位，等会话下次提交再试；提示词截断后为空也直接返回。
 * 副作用：只有守住上述条件的标题写入，写入条件里重新带上 auto/空标题/未删除，并发改名不会被打回。
 */
export async function generateThreadTitle(
  db: MarkArtLandDb,
  threadId: string,
  deps: ThreadTitleGenerationDeps,
): Promise<void> {
  const row = db
    .select({
      title: creationThreads.title,
      titleSource: creationThreads.titleSource,
      deletedAt: creationThreads.deletedAt,
      scopeKind: creationScopes.kind,
      scopeOwnerUserId: creationScopes.ownerUserId,
      scopeProjectId: creationScopes.projectId,
    })
    .from(creationThreads)
    .innerJoin(creationScopes, eq(creationScopes.id, creationThreads.scopeId))
    .where(eq(creationThreads.id, threadId))
    .get();
  // 仍未被命名且仍是 auto 才继续：改名或启发式标题先到一步都会让这次调用变成空操作，
  // 下面写入时的守卫就是竞态的全部处理。
  if (!row || row.deletedAt !== 0 || row.titleSource !== "auto" || row.title.trim()) return;

  const ownerId =
    row.scopeKind === "project" && row.scopeProjectId
      ? (db
          .select({ userId: projects.userId })
          .from(projects)
          .where(eq(projects.id, row.scopeProjectId))
          .get()?.userId ?? null)
      : row.scopeOwnerUserId;
  if (!ownerId) return;

  let llm: LlmClient;
  let callModel: string | undefined;
  if (deps.llm) {
    // 测试替身：模型解析完全交给脚本化客户端。
    llm = deps.llm;
  } else {
    // 没有任何可用的文本模型（个人与系统都没有）：保留占位，等会话下次提交再试。
    let resolvedModel: ResolvedText;
    try {
      resolvedModel = resolveTextLlmForOwner(db, ownerId, null);
    } catch {
      return;
    }
    callModel = encodeModelRef(resolvedModel.providerId, resolvedModel.modelName);
    llm = buildRecordingLlmClient(db, "", "thread:title", undefined, () => resolvedModel);
  }

  const promptText = deps.promptText.trim().slice(0, TITLE_PROMPT_BUDGET);
  if (!promptText) return;

  const response = await llm.call({
    system: TITLE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: promptText }],
    tools: [],
    model: callModel,
  });

  const title = sanitizeLlmTitle(response.text);
  if (!title) return;
  db.update(creationThreads)
    .set({ title, updatedAt: Date.now() })
    .where(
      and(
        eq(creationThreads.id, threadId),
        eq(creationThreads.titleSource, "auto"),
        eq(creationThreads.title, ""),
        eq(creationThreads.deletedAt, 0),
      ),
    )
    .run();
}

/**
 * 提交路由用的 fire-and-forget 入口：绝不抛、绝不阻塞响应，生成被拒也直接吞掉
 * （会话保持未命名占位，等下次提交再试）。
 */
export function scheduleThreadTitleGeneration(
  db: MarkArtLandDb,
  threadId: string,
  deps: ThreadTitleGenerationDeps,
): void {
  void generateThreadTitle(db, threadId, deps).catch(() => {
    // 按契约就是尽力而为——竞态与降级说明见 `generateThreadTitle`。
  });
}
