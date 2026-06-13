import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const configs = db.select().from(providerConfigs).all();
  // Never leak secret input values to the client; only report which are set.
  const safeConfigs = configs.map((c) => ({
    ...c,
    inputValues: Object.fromEntries(Object.keys(c.inputValues).map((k) => [k, "•••"])),
    setKeys: Object.keys(c.inputValues),
  }));
  return NextResponse.json({ providers: BUILTIN_PROVIDERS, configs: safeConfigs });
}
