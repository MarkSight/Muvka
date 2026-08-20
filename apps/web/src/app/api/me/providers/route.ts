import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { maskedProviderInputValues } from "@/lib/server/secrets";
import { eq, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { NextResponse } from "next/server";

/**
 * The signed-in user's own provider connections — never any other user's,
 * never the system tier's raw rows (that's `/api/providers/*`, admin-only).
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.userId, userId)).all();
  const safeConfigs = configs.map((c) => ({
    ...c,
    inputValues: maskedProviderInputValues(c),
    setKeys: Object.keys(c.inputValues),
  }));
  return NextResponse.json({ providers: BUILTIN_PROVIDERS, configs: safeConfigs });
}
