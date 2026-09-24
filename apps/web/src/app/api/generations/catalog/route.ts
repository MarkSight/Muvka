import type { CreationModelCatalogResponse } from "@/lib/creationModelCatalog";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { buildCreationModelCatalog } from "@/lib/server/creationGenerationRegistry";
import { NextResponse } from "next/server";

/**
 * Creation-home model catalog (首页生成卡 · 模型目录).
 *
 * Read-only: the registry's capability projections grouped into model
 * families, each with the signed-in user's own availability and the family's
 * recommended defaults. The composer boots from this BEFORE the first
 * keystroke, so the default recipe is a legal combination of a model the user
 * can actually run — no longer a format fallback waiting for a validate pass.
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const body: CreationModelCatalogResponse = { models: buildCreationModelCatalog(db, userId) };
  return NextResponse.json(body);
}
