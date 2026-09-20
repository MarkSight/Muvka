import { composeScenario } from "@/lib/scenarios/registry";
import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { listScenarioSummaries, saveScenarioConfig } from "@/lib/server/scenarios";
import { ScenarioConfigUpdateSchema, newId } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * Scenario configurations — every scenario (builtin + custom) with its admin
 * state. The creation picker filters `published`; the admin section shows all.
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const scenarios = listScenarioSummaries(db).map((summary) => {
    const composed = composeScenario(summary.config);
    return {
      ...summary.config,
      builtin: summary.builtin,
      overridden: summary.overridden,
      available: composed.available,
      /** resolved landing stage (config entry → first stage → novel fallback) */
      entryStage: composed.entryStageId,
    };
  });
  return NextResponse.json({ scenarios });
}

/** Create a custom scenario; the server assigns the id (= projectType value). */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = ScenarioConfigUpdateSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const result = saveScenarioConfig(db, { ...parsed.data, id: newId("scn") });
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json({ scenario: result.config });
}
