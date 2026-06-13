import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { modelBindings } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** Global model-service bindings: one default model per capability slot. */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const bindings = db.select().from(modelBindings).where(isNull(modelBindings.projectId)).all();
  return NextResponse.json({ bindings });
}

const Body = z.object({
  kind: z.enum(["text", "image", "video", "tts"]),
  slot: z.string().min(1),
  providerId: z.string().min(1),
  /** modelName; for ComfyUI workflows use "comfyui-image:<fileId>" / "comfyui-video:<fileId>" */
  modelName: z.string().min(1),
});

export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const { kind, slot, providerId, modelName } = parsed.data;
  const existing = db
    .select()
    .from(modelBindings)
    .where(
      and(
        isNull(modelBindings.projectId),
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, slot),
      ),
    )
    .get();

  if (existing) {
    db.update(modelBindings)
      .set({ providerId, modelName })
      .where(eq(modelBindings.id, existing.id))
      .run();
  } else {
    db.insert(modelBindings)
      .values({ id: newId("bnd"), projectId: null, kind, slot, providerId, modelName })
      .run();
  }
  return NextResponse.json({ ok: true });
}
