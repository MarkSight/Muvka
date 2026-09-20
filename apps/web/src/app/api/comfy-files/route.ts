import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { adaptComfyWorkflow } from "@/lib/server/comfyAdapt";
import { serverContext } from "@/lib/server/context";
import {
  createComfyWorkflowFile,
  failComfyWorkflowFile,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { comfyApiFiles } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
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
  /** kind reflects the primary media output: image, video (may include audio), or audio. */
  kind: z.enum(["image", "video", "audio"]),
  json: z.string().min(2),
});

/** Register a ComfyUI API-format workflow file (multiple files supported). */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    JSON.parse(parsed.data.json);
  } catch {
    return NextResponse.json({ error: "invalid_workflow_json" }, { status: 400 });
  }
  const { db } = serverContext();
  const file = createComfyWorkflowFile(db, parsed.data);
  // Background skill: check, adapt, and register the workflow. Fire-and-forget;
  // it writes status (ready | failed) back to the row for the UI to poll.
  void adaptComfyWorkflow(db, file.id).catch(() => {
    failComfyWorkflowFile(db, file.id, "adaptation crashed");
  });
  return NextResponse.json({ file: { ...file, json: undefined } });
}
