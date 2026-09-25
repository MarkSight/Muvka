import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { deleteGenerationOutput } from "@/lib/server/privateCreationDeletion";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ outputId: string }> };

/** Permanently hide one settled candidate from its owner's creation timeline. */
export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { outputId } = await ctx.params;
  const { db } = serverContext();
  const result = deleteGenerationOutput(db, userId, outputId);
  if (!result.ok) {
    const status = result.kind === "not_found" ? 404 : 409;
    return NextResponse.json({ error: result.kind }, { status });
  }

  return NextResponse.json({ deleted: true });
}
