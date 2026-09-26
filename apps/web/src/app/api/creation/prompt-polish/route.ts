/**
 * 首页生成卡的 AI 润色出口：把用户草稿改写成更适合目标模型出片的提示词。
 *
 * 数据通道：composer → 本模块（校验入参与错误映射）→ `creationPromptPolish.polishCreationPrompt`
 * （LLM 契约、提示词模板、输出清洗都在 owner 里）→ 返回改写后的文本。
 * 边界：除了那次记进用量表但不扣费（没有可计费项目，凭证按 owner 解析）的文本模型调用，没有副作用
 * ——不落库、不建任务，结果是否采用由 composer 决定（界面提供一键还原）。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { POLISH_MAX_INPUT_CHARS, polishCreationPrompt } from "@/lib/server/creationPromptPolish";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CreationGenerationModeSchema, GenerationModalitySchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 润色请求体：草稿、目标模型族与生成意图。
 *
 * `references` 是这次生成会带的参考素材数量，用来在提示词里按「图1/图2」指代，不影响本接口的调用；
 * `durationSec` 单位秒；`aspect` 是画幅字符串。
 */
const PolishBodySchema = z
  .object({
    /** 待润色草稿，上限 `POLISH_MAX_INPUT_CHARS`（4,000 字符）。 */
    text: z.string().trim().min(1).max(POLISH_MAX_INPUT_CHARS),
    /** 目标模型族 id，用来注入该族的专属技能段落。 */
    familyId: z.string().min(1).max(160),
    modality: GenerationModalitySchema,
    mode: CreationGenerationModeSchema,
    references: z
      .object({
        image: z.number().int().min(0).max(64),
        video: z.number().int().min(0).max(64),
        audio: z.number().int().min(0).max(64),
      })
      .strict(),
    durationSec: z.number().int().min(1).max(300).optional(),
    aspect: z.string().max(32).optional(),
    nativeAudio: z.boolean().optional(),
  })
  .strict();

/**
 * 润色一段提示词草稿。
 *
 * 鉴权：`currentUserId`，未登录 401 `unauthorized`；模型与凭证用调用方自己的默认文本模型
 * （个人连接 → 系统连接，见 `llm.ts` 的解析顺序），不读别的用户的东西。
 * 输入：body 为 `PolishBodySchema`（本文件内定义，不导出，`.strict()`）。
 * 输出：`{ text }`，已去掉 Markdown 围栏与前缀的润色结果。
 * 错误：400 `invalid_input`（附 `fields`）；409 `text_model_unavailable`（解析不出可用文本模型）；
 * 502 `empty_result`（模型返回空）与 `polish_failed`（调用本身失败：provider 鉴权/配额、网络等）。
 * 失败都不改草稿，客户端自行决定是否重试。
 * 副作用：一次带 `req.signal`（客户端断开即中止）的文本模型调用；不落库。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PolishBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db } = serverContext();
  try {
    const outcome = await polishCreationPrompt(db, userId, parsed.data, { signal: req.signal });
    if (!outcome.ok) {
      return NextResponse.json(
        { error: outcome.reason },
        { status: outcome.reason === "text_model_unavailable" ? 409 : 502 },
      );
    }
    return NextResponse.json({ text: outcome.text });
  } catch (err) {
    // 文本调用失败的很多原因（provider 鉴权/配额、网络故障）不是 `polishCreationPrompt`
    // 能归成 `PolishOutcome` 的类型；在这里打日志是失败原因唯一留存的地方。客户端只需要知道
    // 润色没成，不需要 provider 细节。
    console.error("[prompt-polish] text call failed", err);
    return NextResponse.json({ error: "polish_failed" }, { status: 502 });
  }
}
