import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { readAgentSettings, writeAgentSettings } from "@/lib/server/agentSettings";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { AgentSettingsSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  return NextResponse.json({ settings: readAgentSettings() });
}

export async function PUT(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = AgentSettingsSchema.partial().safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  return NextResponse.json({ settings: writeAgentSettings(parsed.data) });
}
