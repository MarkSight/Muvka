import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { POLISH_MAX_INPUT_CHARS, polishCreationPrompt } from "@/lib/server/creationPromptPolish";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CreationGenerationModeSchema, GenerationModalitySchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * AI prompt polish (首页生成卡 · AI 润色). Side-effect free apart from the
 * recorded (uncharged) text-model call: nothing is persisted, the composer
 * decides whether to keep the result (the UI offers a one-tap revert).
 */
const PolishBodySchema = z
  .object({
    text: z.string().trim().min(1).max(POLISH_MAX_INPUT_CHARS),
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
    // The text call itself (as opposed to resolving which model/credentials to
    // use) can fail for reasons `polishCreationPrompt` doesn't turn into a
    // typed `PolishOutcome` — provider auth/quota errors, network faults, etc.
    // Logging here is the only place that failure reason survives; the client
    // only ever needs to know polish didn't work, never the provider detail.
    console.error("[prompt-polish] text call failed", err);
    return NextResponse.json({ error: "polish_failed" }, { status: 502 });
  }
}
