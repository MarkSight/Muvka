import { ADMIN_PREVIEW_COOKIE } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { isLocalEdition } from "@/lib/server/deployment";
import { users } from "@markartland/db";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ user: null });
  const { db } = serverContext();
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) return NextResponse.json({ user: null });
  const canPreview = user.role === "admin" && !isLocalEdition();
  const preview = canPreview && (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1";
  return NextResponse.json({
    user: {
      id: user.id,
      name: user.name,
      locale: user.locale,
      role: canPreview && !preview ? "admin" : "user",
      canPreview,
      preview,
    },
  });
}
