import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { comfyApiFiles } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ fileId: string }> };

export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { fileId } = await ctx.params;
  const { db } = serverContext();
  db.delete(comfyApiFiles).where(eq(comfyApiFiles.id, fileId)).run();
  return NextResponse.json({ ok: true });
}
