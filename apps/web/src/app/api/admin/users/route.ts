import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { createUserByAdmin } from "@/lib/server/auth";
import { accountCommerce } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { users } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z
  .object({
    name: z.string().trim().min(1).max(128),
    password: z.string().min(8).max(1024),
    role: z.enum(["admin", "user"]).default("user"),
  })
  .strict();

export async function GET(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .safeParse(new URL(req.url).searchParams.get("offset") ?? 0);
  if (!offset.success)
    return NextResponse.json(
      { error: "invalid_input", fields: offset.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const rows = db
    .select()
    .from(users)
    .orderBy(users.createdAt, users.id)
    .limit(50)
    .offset(offset.data)
    .all();
  return NextResponse.json({
    users: rows.map(({ passwordHash: _passwordHash, ...user }) => ({
      ...user,
      ...accountCommerce(db, user.id),
    })),
  });
}

export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const { passwordHash: _passwordHash, ...user } = createUserByAdmin(
      parsed.data.name,
      parsed.data.password,
      parsed.data.role,
    );
    return NextResponse.json({ user }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "user_exists" || error.message.includes("UNIQUE"))
    ) {
      return NextResponse.json({ error: "user_exists" }, { status: 409 });
    }
    throw error;
  }
}
