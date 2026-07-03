import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { deleteScenarioConfig, saveScenarioConfig } from "@/lib/server/scenarios";
import { SCENARIO_ID_RE, ScenarioConfigUpdateSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ id: string }> };

/**
 * Upsert one scenario config. For a builtin id this writes the override row
 * that shadows the code default; for a custom id it edits the row in place.
 */
export async function PUT(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  if (!SCENARIO_ID_RE.test(id)) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const parsed = ScenarioConfigUpdateSchema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const result = saveScenarioConfig(db, { ...parsed.data, id });
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json({ scenario: result.config });
}

/**
 * Delete a custom scenario, or reset a builtin to its code default by
 * removing its override row. 404 when there is no stored row to remove.
 */
export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const { db } = serverContext();
  const deleted = deleteScenarioConfig(db, id);
  if (!deleted) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
