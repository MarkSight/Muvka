import { currentUserId } from "@/lib/server/auth";
import { type ConnectionModelKind, providerForModelRef } from "@/lib/server/connectionStatus";
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { cachedConnectionSnapshot } from "@/lib/server/healthCache";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, type ConnectionStatus } from "@markartland/providers";
import type { ModelKind } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Sidebar connection indicators: for each model kind report the status of
 * the enabled provider serving that kind (local servers get a live ping).
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.enabled, true)).all();

  const projectId = new URL(req.url).searchParams.get("projectId");
  const kinds: ModelKind[] = ["text", "image", "video", "tts"];
  const result: Record<string, ConnectionStatus | null> = {};

  for (const kind of kinds) {
    const modelRef = projectId ? defaultModelRefForKind(db, projectId, kind) : null;
    const provider = providerForModelRef(
      kind as ConnectionModelKind,
      modelRef,
      configs.map((config) => ({ ...config, lastTestAt: null, lastTestOk: null })),
      BUILTIN_PROVIDERS,
    );
    result[kind] = provider
      ? cachedConnectionSnapshot(provider.def, {
          ...provider.config,
          lastTestAt: null,
          lastTestOk: null,
        })
      : null;
  }

  return NextResponse.json({ connections: result });
}
