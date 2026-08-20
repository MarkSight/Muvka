import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { users } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ user: null });
  const { db } = serverContext();
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) return NextResponse.json({ user: null });
  return NextResponse.json({
    user: { id: user.id, name: user.name, locale: user.locale, role: user.role },
  });
}
