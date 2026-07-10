import { loginOrRegister, setSession } from "@/lib/server/auth";
import {
  LOGIN_BODY_MAX_BYTES,
  RequestBodyError,
  consumeLoginAttempt,
  readJsonBody,
  resetLoginAttempts,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  name: z.string().trim().min(1).max(128),
  password: z.string().min(8).max(1024),
});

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
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const attemptKey = parsed.data.name.toLocaleLowerCase("en-US");
  if (!consumeLoginAttempt(attemptKey)) {
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  }
  try {
    const user = loginOrRegister(parsed.data.name, parsed.data.password);
    await setSession(user.id);
    resetLoginAttempts(attemptKey);
    return NextResponse.json({ id: user.id, name: user.name, locale: user.locale });
  } catch (err) {
    if (err instanceof Error && err.message === "invalid_credentials") {
      return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
    }
    if (err instanceof Error && err.message === "registration_closed") {
      return NextResponse.json({ error: "registration_closed" }, { status: 403 });
    }
    console.error("login failed:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
