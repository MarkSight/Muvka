import { reconcileAllAssets } from "@/lib/server/assetReconcile";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { STORAGE_CATEGORIES, clearCategory, storageStats } from "@/lib/server/storage";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ category: z.enum(STORAGE_CATEGORIES) });

/** Wipe one storage subdirectory, then reset any assets whose media it held. */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  clearCategory(db, parsed.data.category);
  reconcileAllAssets(db);
  return NextResponse.json(storageStats(db));
}
