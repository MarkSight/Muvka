import { accountCommerce, commerceConfig } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  countStoryboardImageReferences,
  routeStoryboardImageModel,
} from "@/lib/server/storyboardImageModelRouting";
import { imageModelReferenceLimit, resolveJobProvider } from "@/lib/server/workers";
import { storyboards } from "@muvka/db";
import { storyboardDialogueLines } from "@muvka/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  kind: z.enum(["image", "tts"]),
  storyboardIds: z.array(z.string()).min(1),
  model: z.string().nullable().default(null),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const { kind, model, storyboardIds } = parsed.data;
  const rows = db
    .select({ id: storyboards.id, videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, storyboardIds)))
    .all();
  const defaultModel = model ? null : defaultModelRefForKind(db, projectId, kind);
  const account = accountCommerce(db, project.userId);
  const tariffs = commerceConfig(db).tariffs;
  const models = new Set<string>();
  let credits = 0;
  let units = 0;
  let requestCount = 0;
  let personal = false;
  let unknown = false;
  for (const row of rows) {
    const requests =
      kind === "image"
        ? [1]
        : storyboardDialogueLines(row.videoDesc).map(({ line }) => line.length);
    requestCount += requests.length;
    units += requests.reduce((sum, n) => sum + n, 0);
    let ref = model ?? defaultModel;
    if (kind === "image") {
      const route = routeStoryboardImageModel({
        requestedModel: model,
        defaultModel,
        refCount: countStoryboardImageReferences(db, projectId, row.id),
        declaredReferences: (candidate) => imageModelReferenceLimit(db, projectId, candidate),
      });
      ref = route.ok ? route.model : null;
    }
    if (!ref) {
      unknown = true;
      continue;
    }
    try {
      const resolved = resolveJobProvider(db, projectId, kind, ref);
      models.add(resolved.modelName);
      if (resolved.config.userId) {
        personal = true;
        continue;
      }
      if (account.unlimited) continue;
      const rate = tariffs.find(
        (t) =>
          t.providerId === resolved.def.id && t.model === resolved.modelName && t.kind === kind,
      );
      if (!rate) {
        unknown = true;
        continue;
      }
      for (const n of requests) credits += Math.ceil(n * rate.creditsPerUnit);
    } catch {
      unknown = true;
    }
  }
  return NextResponse.json({
    units,
    requestCount,
    models: [...models],
    credits: unknown ? null : credits,
    balance: account.balance,
    personal,
  });
}
