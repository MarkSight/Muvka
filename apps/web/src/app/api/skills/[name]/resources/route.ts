import { currentUserId } from "@/lib/server/auth";
import { listSkillResources } from "@/lib/server/skills";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ name: string }> };

export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name } = await ctx.params;
  try {
    return NextResponse.json({ resources: listSkillResources(name) });
  } catch (err) {
    return NextResponse.json(
      {
        error: "invalid_resource",
        message: err instanceof Error ? err.message : "Invalid resource",
      },
      { status: 400 },
    );
  }
}
