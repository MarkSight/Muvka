import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { upsertGlobalModelBinding } from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { modelBindings } from "@markartland/db";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** Global model-service bindings: one default model per capability slot. */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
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
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  upsertGlobalModelBinding(db, parsed.data);
  return NextResponse.json({ ok: true });
}
