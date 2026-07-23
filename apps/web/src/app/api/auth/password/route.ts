import { changeUserPassword, currentUser, setSession, verifyPassword } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(8).max(1024),
});

/**
 * Change the current user's password. Requires the existing password for
 * verification. On success all sessions (including the current one) are
 * revoked and a fresh session is issued so the caller stays logged in.
 */
export async function PATCH(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  if (!verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  changeUserPassword(user.id, parsed.data.newPassword);
  // Re-issue a session so the caller doesn't get logged out.
  await setSession(user.id);
  emitAuthAudit({ event: "password_change", username: user.name, userId: user.id });
  return NextResponse.json({ ok: true });
}
