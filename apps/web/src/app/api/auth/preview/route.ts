import { ADMIN_PREVIEW_COOKIE, authorizeSystemAdmin } from "@/lib/server/adminGuard";
import { currentUser } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function POST(req: Request) {
  const admin = authorizeSystemAdmin(await currentUser());
  if (!admin.ok) return admin.response;
  const parsed = z
    .object({ enabled: z.boolean() })
    .strict()
    .safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  (await cookies()).set(ADMIN_PREVIEW_COOKIE, parsed.data.enabled ? "1" : "0", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  });
  return NextResponse.json({ ok: true });
}
