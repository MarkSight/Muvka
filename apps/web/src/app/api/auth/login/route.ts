import { loginOrRegister, setSession } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import {
  consumeLoginAttempts,
  loginAttemptKeys,
  loginIpAttemptKey,
  refundSuccessfulLoginIp,
  resetLoginAttempts,
} from "@/lib/server/loginRateLimit";
import {
  LOGIN_BODY_MAX_BYTES,
  RequestBodyError,
  clientIp,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { loginBody } from "./body";

export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  const parsed = loginBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const ip = clientIp(req);
  const attemptKeys = loginAttemptKeys(parsed.data.name, ip);
  const attemptTime = Date.now();
  if (!consumeLoginAttempts(attemptKeys, attemptTime)) {
    emitAuthAudit({ event: "login_rate_limited", username: parsed.data.name, ip });
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  }
  try {
    const user = loginOrRegister(parsed.data.name, parsed.data.password);
    await setSession(user.id);
    // A known account must not reset the source budget for attacks on others.
    resetLoginAttempts(attemptKeys.filter((key) => key !== loginIpAttemptKey(ip)));
    refundSuccessfulLoginIp(ip, attemptTime);
    emitAuthAudit({ event: "login_success", username: user.name, userId: user.id, ip });
    return NextResponse.json({ id: user.id, name: user.name, locale: user.locale });
  } catch (err) {
    if (err instanceof Error && err.message === "invalid_credentials") {
      emitAuthAudit({
        event: "login_failure",
        username: parsed.data.name,
        ip,
        detail: "invalid_credentials",
      });
      return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
    }
    if (err instanceof Error && err.message === "registration_closed") {
      emitAuthAudit({
        event: "login_failure",
        username: parsed.data.name,
        ip,
        detail: "registration_closed",
      });
      return NextResponse.json({ error: "registration_closed" }, { status: 403 });
    }
    console.error("[login] login failed:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
