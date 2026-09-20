import { registerUser, registrationBody, setSession } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { consumeLoginAttempts, loginAttemptKeys } from "@/lib/server/loginRateLimit";
import { clientIp, readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

export async function POST(req: Request) {
  const parsed = registrationBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const ip = clientIp(req);
  if (!consumeLoginAttempts(loginAttemptKeys(parsed.data.name, ip)))
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  try {
    const user = registerUser(parsed.data);
    await setSession(user.id);
    emitAuthAudit({ event: "registration", userId: user.id, username: user.name, ip });
    return NextResponse.json({ id: user.id, name: user.name, role: "user" }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message === "user_exists")
      return NextResponse.json({ error: "user_exists" }, { status: 409 });
    throw error;
  }
}
