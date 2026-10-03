/**
 * 未确认生成提交的客户端意图。Shell 在第一次网络调用前冻结 requestId/配方/作用域，
 * thread 创建回执到达即保存，断网或刷新后重试复用同一提交。服务端仍校验身份与所有引用。
 * 成功才清除；编辑配方或显式新建会话表示新的意图。内存副本可覆盖 storage 不可用的场景。
 */
import { CreationScopeSelectionSchema, GenerationRecipeSchema } from "@markartland/shared";
import { z } from "zod";

const IntentSchema = z.object({
  requestId: z.string().min(1).max(128),
  sourceThreadId: z.string().nullable(),
  threadId: z.string().nullable(),
  recipe: GenerationRecipeSchema,
  scope: CreationScopeSelectionSchema,
});
export type GenerationSubmissionIntent = z.infer<typeof IntentSchema>;
export const SUBMISSION_INTENT_PREFIX = "mal.creation.submission.v1:";
export function submissionIntentKey(userId: string, threadId: string | null): string {
  return `${SUBMISSION_INTENT_PREFIX}${JSON.stringify([userId, threadId])}`;
}
export function readSubmissionIntent(
  storage: Storage | undefined,
  key: string,
): GenerationSubmissionIntent | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw || raw.length > 1_000_000) return null;
    const parsed = IntentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export function saveSubmissionIntent(
  storage: Storage | undefined,
  key: string,
  intent: GenerationSubmissionIntent,
): void {
  try {
    storage?.setItem(key, JSON.stringify(intent));
  } catch {
    /* 内存副本继续支持本页重试。 */
  }
}
export function clearSubmissionIntent(
  storage: Storage | undefined,
  key: string,
  requestId: string,
): void {
  try {
    if (readSubmissionIntent(storage, key)?.requestId === requestId) storage?.removeItem(key);
  } catch {
    /* storage 不可用时由内存副本清除。 */
  }
}
