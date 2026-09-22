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
 * Automatic thread titling (first submission, D-005 auto-title slot).
 *
 * Two stages, both best-effort and never overriding a user title:
 * 1. Synchronous heuristic (`deriveAutoTitle`) runs inside the submission
 *    transaction path — most generation prompts ARE a good title once the
 *    composer noise (asset mentions, hex fragments) is stripped.
 * 2. When the heuristic finds no usable topic (e.g. a prompt that is only
 *    "#94e1"), the generations route schedules this module fire-and-forget:
 *    one small text-model call turns the raw prompt into a short readable
 *    title and fills the still-empty auto slot.
 *
 * The write is guarded on `titleSource='auto' AND title=''`: a rename that
 * lands meanwhile (titleSource → user) or a concurrent submission that
 * heuristic-titled the thread always wins over the async result.
 */

/** How much of the raw prompt the namer sees; prompts cap at 20k chars. */
const TITLE_PROMPT_BUDGET = 600;

const TITLE_SYSTEM_PROMPT = [
  "你是生成会话的命名助手。根据用户给出的生成提示词，起一个简短、具体、可读的会话标题：",
  "- 使用提示词的主要内容语言（中文提示词输出中文标题）",
  "- 中文不超过 16 个字，英文不超过 8 个单词",
  "- 直接输出标题本身：不要引号、句号、前缀或任何解释",
  "- 若提示词很短或没有明确主题（如颜色值、单词、符号），根据其用途起一个简洁的标题",
].join("\n");

export interface ThreadTitleGenerationDeps {
  /** Raw first-submission prompt text (from the route's normalized recipe). */
  promptText: string;
  /** Test seam: scripted client replaces the recording LLM client entirely. */
  llm?: LlmClient;
}

/** Strip labels/quotes/line breaks the model may wrap the title in, then cap length. */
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
 * Generate and fill the title for a thread whose auto slot is still empty.
 * Resolves the text model against the thread owner's OWN connections
 * (personal first, system fallback — same isolation as every other text call),
 * but never charges credits: titling is a system convenience, so the recording
 * client runs with the "" "system-internal, uncharged" projectId.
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
  // Still untitled + still auto? A rename or a heuristic title landing first
  // makes this job a no-op — the guard below is the whole race story.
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
    // Test seam: the scripted client owns model resolution entirely.
    llm = deps.llm;
  } else {
    // No enabled text model (personal or system) — leave the placeholder and
    // try again on the thread's next submission.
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
 * Fire-and-forget entrypoint for the submission routes: never throws, never
 * blocks the response, and a rejected generation is swallowed (the thread
 * simply keeps its untitled placeholder until the next submission).
 */
export function scheduleThreadTitleGeneration(
  db: MarkArtLandDb,
  threadId: string,
  deps: ThreadTitleGenerationDeps,
): void {
  void generateThreadTitle(db, threadId, deps).catch(() => {
    // Best-effort by contract — see generateThreadTitle's guard notes.
  });
}
