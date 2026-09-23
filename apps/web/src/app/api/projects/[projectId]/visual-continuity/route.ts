import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  VISUAL_CONTINUITY_TARGET_KINDS,
  type VisualContinuityTargetKind,
  isVisualContinuityTargetKind,
  loadVisualContinuityItems,
} from "@/lib/server/visualContinuityView";
import { NextResponse } from "next/server";

/** Bound one request so a page with many rows cannot ask for an unbounded read. */
const MAX_TARGETS = 200;

/**
 * Read-only visual-consistency view for the production page (T-E06-F03-036).
 * The page sends the rows it is currently displaying (`kind` + `ids`); the
 * composition itself lives in `lib/server/visualContinuityView.ts` and reuses
 * the continuity owners — nothing is recomputed here.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const kindParam = url.searchParams.get("kind") ?? "";
  if (!isVisualContinuityTargetKind(kindParam)) {
    return NextResponse.json(
      { error: "invalid_input", expectedKind: VISUAL_CONTINUITY_TARGET_KINDS },
      { status: 400 },
    );
  }
  const kind: VisualContinuityTargetKind = kindParam;
  const ids = [
    ...new Set(
      url.searchParams
        .getAll("id")
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return NextResponse.json({ items: [] });
  if (ids.length > MAX_TARGETS) {
    return NextResponse.json(
      { error: "invalid_input", maxTargets: MAX_TARGETS, requested: ids.length },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const items = loadVisualContinuityItems(db, {
    projectId,
    targets: ids.map((id) => ({ kind, id })),
  });
  return NextResponse.json({ items });
}
