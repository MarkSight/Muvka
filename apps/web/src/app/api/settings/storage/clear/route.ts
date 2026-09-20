import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { reconcileAllAssets } from "@/lib/server/assetReconcile";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { STORAGE_CATEGORIES, clearCategory, storageStats } from "@/lib/server/storage";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ category: z.enum(STORAGE_CATEGORIES) });

/** Wipe one storage subdirectory, then reset any assets whose media it held. */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  clearCategory(db, parsed.data.category);
  reconcileAllAssets(db);
  return NextResponse.json(storageStats(db));
}
