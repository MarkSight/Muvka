import { resolveAssetReferences } from "@/lib/server/assetReverseLookup";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

const Query = z.object({
  assetId: z.string().min(1),
  assetKind: z.enum(["asset", "derived_asset"]),
});

/** Read-only reverse lookup of where an asset is referenced, grouped by episode. */
export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const parsed = Query.safeParse({
    assetId: url.searchParams.get("assetId"),
    assetKind: url.searchParams.get("assetKind"),
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  try {
    // `found:false` (asset absent from this project) is a legitimate 200 answer,
    // distinct from "confirmed zero references". A thrown DB error is a real
    // failure and must NOT be swallowed into an empty list.
    const result = resolveAssetReferences(db, { projectId, ...parsed.data });
    return NextResponse.json(result);
  } catch {
    return NextResponse.json({ error: "lookup_failed" }, { status: 500 });
  }
}
