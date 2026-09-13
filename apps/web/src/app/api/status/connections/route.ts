import { currentUserId } from "@/lib/server/auth";
import { type ConnectionModelKind, providerForModelRef } from "@/lib/server/connectionStatus";
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind, defaultModelRefForOwner } from "@/lib/server/defaultModels";
import { cachedConnectionSnapshot } from "@/lib/server/healthCache";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { BUILTIN_PROVIDERS, type ConnectionStatus } from "@markartland/providers";
import type { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * Sidebar connection indicators: for each model kind report the status of
 * the enabled provider serving that kind (local servers get a live ping).
 * Scoped to the signed-in user's own tier (personal → system fallback), so
 * the indicator never reflects another user's connection.
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  const configs = enabledProviderConfigsForOwner(db, userId).map((entry) => entry.config);

  const projectId = new URL(req.url).searchParams.get("projectId");
  const kinds: ModelKind[] = ["text", "image", "video", "tts"];
  const result: Record<string, ConnectionStatus | null> = {};

  for (const kind of kinds) {
    // The default binding is global regardless of project (2026-08-20 范围收
    // 缩) — a caller with no project (creation home) still gets the REAL
    // default, not an arbitrary "first enabled provider" guess.
    const modelRef = projectId
      ? defaultModelRefForKind(db, projectId, kind)
      : defaultModelRefForOwner(db, userId, kind);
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
