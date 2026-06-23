import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { setStorageRoot, storageStats } from "@/lib/server/storage";
import { defaultDataDir } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json({ ...storageStats(db), default: defaultDataDir() });
}

const Body = z.object({ root: z.string() });

export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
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
