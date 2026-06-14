import { currentUserId } from "@/lib/server/auth";
import { adaptComfyWorkflow } from "@/lib/server/comfyAdapt";
import { serverContext } from "@/lib/server/context";
import { comfyApiFiles } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const files = db
    .select({
      id: comfyApiFiles.id,
      name: comfyApiFiles.name,
      kind: comfyApiFiles.kind,
      status: comfyApiFiles.status,
      errorReason: comfyApiFiles.errorReason,
      createdAt: comfyApiFiles.createdAt,
    })
    .from(comfyApiFiles)
    .orderBy(desc(comfyApiFiles.createdAt))
    .all();
  return NextResponse.json({ files });
}

const Body = z.object({
  name: z.string().min(1),
  kind: z.enum(["image", "video"]),
  json: z.string().min(2),
});

/** Register a ComfyUI API-format workflow file (multiple files supported). */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  try {
    JSON.parse(parsed.data.json);
  } catch {
    return NextResponse.json({ error: "invalid_workflow_json" }, { status: 400 });
  }
  const { db } = serverContext();
  const file = { id: newId("cwf"), ...parsed.data, status: "adapting", createdAt: now() };
  db.insert(comfyApiFiles).values(file).run();
  // Background skill: check, adapt, and register the workflow. Fire-and-forget;
  // it writes status (ready | failed) back to the row for the UI to poll.
  void adaptComfyWorkflow(db, file.id).catch(() => {
    db.update(comfyApiFiles)
      .set({ status: "failed", errorReason: "adaptation crashed" })
      .where(eq(comfyApiFiles.id, file.id))
      .run();
  });
  return NextResponse.json({ file: { ...file, json: undefined } });
}
