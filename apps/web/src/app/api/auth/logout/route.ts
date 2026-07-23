import { clearSession, currentUser } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { NextResponse } from "next/server";

export async function POST() {
  const user = await currentUser();
  await clearSession();
  if (user) {
    emitAuthAudit({ event: "logout", username: user.name, userId: user.id });
  }
  return NextResponse.json({ ok: true });
}
