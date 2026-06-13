import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, type ConnectionStatus, checkConnection } from "@markartland/providers";
import type { ModelKind } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Sidebar connection indicators: for each model kind report the status of
 * the enabled provider serving that kind (local servers get a live ping).
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.enabled, true)).all();

  const kinds: ModelKind[] = ["text", "image", "video", "tts"];
  const result: Record<string, ConnectionStatus | null> = {};

  await Promise.all(
    kinds.map(async (kind) => {
      // First enabled provider that offers this kind wins the indicator.
      for (const config of configs) {
        const def = BUILTIN_PROVIDERS.find((p) => p.id === config.providerId);
        if (!def || !def.models.some((m) => m.kind === kind)) continue;
        result[kind] = await checkConnection(def, {
          ...config,
          lastTestAt: null,
          lastTestOk: null,
        });
        return;
      }
      result[kind] = null;
    }),
  );

  return NextResponse.json({ connections: result });
}
