import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { isNull, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { NextResponse } from "next/server";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  // System tier only — admin never sees any user's personal connection row.
  const configs = db.select().from(providerConfigs).where(isNull(providerConfigs.userId)).all();
  // Non-sensitive declared inputs echo their saved value; secrets collapse to
  // a "saved" marker and never leave the server.
  const safeConfigs = configs.map((c) => {
    const def = BUILTIN_PROVIDERS.find((p) => p.id === c.providerId);
    return {
      ...c,
      inputValues: maskedProviderInputValues(c, def),
      setKeys: providerSetKeys(c, def),
    };
  });
  return NextResponse.json({ providers: BUILTIN_PROVIDERS, configs: safeConfigs });
}
