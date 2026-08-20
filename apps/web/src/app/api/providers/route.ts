import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { maskedProviderInputValues } from "@/lib/server/secrets";
import { isNull, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { NextResponse } from "next/server";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  // System tier only — admin never sees any user's personal connection row.
  const configs = db.select().from(providerConfigs).where(isNull(providerConfigs.userId)).all();
  // Never leak secret input values to the client; only report which are set.
  const safeConfigs = configs.map((c) => ({
    ...c,
    inputValues: maskedProviderInputValues(c),
    setKeys: Object.keys(c.inputValues),
  }));
  return NextResponse.json({ providers: BUILTIN_PROVIDERS, configs: safeConfigs });
}
