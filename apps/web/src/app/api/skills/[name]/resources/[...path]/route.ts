import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  SKILL_RESOURCE_MAX_BYTES,
  deleteSkillResource,
  readSkillResource,
  writeSkillResource,
} from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ name: string; path: string[] }> };

const PutBody = z.object({ content: z.string().max(SKILL_RESOURCE_MAX_BYTES) });

function resourcePath(parts: string[]): string {
  return parts.join("/");
}

export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name, path } = await ctx.params;
  try {
    const content = readSkillResource(name, resourcePath(path));
    if (content === null) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ content });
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

export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name, path } = await ctx.params;
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    writeSkillResource(name, resourcePath(path), parsed.data.content);
    return NextResponse.json({ ok: true });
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

export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name, path } = await ctx.params;
  try {
    if (!deleteSkillResource(name, resourcePath(path))) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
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
