import { loginOrRegister, setSession } from "@/lib/server/auth";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ name: z.string().min(1), password: z.string().min(4) });

export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  try {
    const user = loginOrRegister(parsed.data.name, parsed.data.password);
    await setSession(user.id);
    return NextResponse.json({ id: user.id, name: user.name, locale: user.locale });
  } catch (err) {
    if (err instanceof Error && err.message === "invalid_credentials") {
      return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
    }
    console.error("login failed:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
