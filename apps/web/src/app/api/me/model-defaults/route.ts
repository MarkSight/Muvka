import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  OwnerModelSourceError,
  clearPersonalModelDefault,
  personalDefaultForKind,
  setPersonalModelDefault,
} from "@/lib/server/personalModels";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const KINDS = ["text", "image", "video", "tts"] as const;

/** The signed-in user's explicit per-kind default model selections (D-004). */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const defaults = Object.fromEntries(
    KINDS.map((kind) => [kind, personalDefaultForKind(db, userId, kind)]),
  );
  return NextResponse.json({ defaults });
}

const PutBody = z
  .object({
    kind: ModelKind,
    providerId: z.string().min(1).max(128),
    modelName: z.string().min(1).max(256),
    scope: z.enum(["user", "system"]),
  })
  .strict();

export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  try {
    setPersonalModelDefault(db, userId, parsed.data);
  } catch (error) {
    if (error instanceof OwnerModelSourceError) {
      const status = error.code === "unknown_provider" ? 404 : 400;
      return NextResponse.json({ error: error.code }, { status });
    }
    throw error;
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const kind = ModelKind.safeParse(new URL(req.url).searchParams.get("kind"));
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });

  const { db } = serverContext();
  clearPersonalModelDefault(db, userId, kind.data);
  return new NextResponse(null, { status: 204 });
}
