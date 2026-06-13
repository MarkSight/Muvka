import { readAgentSettings, writeAgentSettings } from "@/lib/server/agentSettings";
import { currentUserId } from "@/lib/server/auth";
import { AgentSettingsSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ settings: readAgentSettings() });
}

export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = AgentSettingsSchema.partial().safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  return NextResponse.json({ settings: writeAgentSettings(parsed.data) });
}
