import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { deleteComfyWorkflowFile } from "@/lib/server/dataObjects/systemConfigCommands";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ fileId: string }> };

export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { fileId } = await ctx.params;
  const { db } = serverContext();
  deleteComfyWorkflowFile(db, fileId);
  return NextResponse.json({ ok: true });
}
