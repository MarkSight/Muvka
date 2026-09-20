import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { setStorageRoot, storageStats } from "@/lib/server/storage";
import { defaultDataDir } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  return NextResponse.json({ ...storageStats(db), default: defaultDataDir() });
}

const Body = z.object({ root: z.string() });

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
  try {
    const root = setStorageRoot(db, parsed.data.root);
    return NextResponse.json({ ...storageStats(db), root, default: defaultDataDir() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "invalid_storage_root" },
      { status: 400 },
    );
  }
}
