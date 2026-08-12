import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { createUserByAdmin } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { users } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  name: z.string().trim().min(1).max(128),
  password: z.string().min(8).max(1024),
  role: z.enum(["admin", "user"]).default("user"),
});

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const rows = serverContext().db.select().from(users).all();
  return NextResponse.json({
    users: rows.map(({ passwordHash: _passwordHash, ...user }) => user),
  });
}

export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  try {
    const { passwordHash: _passwordHash, ...user } = createUserByAdmin(
      parsed.data.name,
      parsed.data.password,
      parsed.data.role,
    );
    return NextResponse.json({ user }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return NextResponse.json({ error: "user_exists" }, { status: 409 });
    }
    throw error;
  }
}
