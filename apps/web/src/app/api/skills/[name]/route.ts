import { readFileSync } from "node:fs";
import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { SKILL_MD_MAX_BYTES, listSkills, setSkillEnabled, writeSkill } from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ name: string }> };

export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name } = await ctx.params;
  const skill = listSkills().find((s) => s.name === name);
  if (!skill) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const raw = readFileSync(skill.path, "utf8");
  return NextResponse.json({ skill: { ...skill, instructions: undefined }, raw });
}

const PutBody = z.object({ raw: z.string().min(1).max(SKILL_MD_MAX_BYTES) });

/** Save full SKILL.md content. Builtin skills are shadowed in the user dir. */
export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name } = await ctx.params;
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (!/^---\n[\s\S]*?\n---/.test(parsed.data.raw)) {
    return NextResponse.json({ error: "missing_frontmatter" }, { status: 400 });
  }
  try {
    writeSkill(name, parsed.data.raw);
  } catch (err) {
    return NextResponse.json(
      { error: "invalid_skill", message: err instanceof Error ? err.message : "Invalid skill" },
      { status: 400 },
    );
  }
  return NextResponse.json({ ok: true });
}

const PatchBody = z.object({ enabled: z.boolean() });

export async function PATCH(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name } = await ctx.params;
  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  setSkillEnabled(name, parsed.data.enabled);
  return NextResponse.json({ ok: true });
}
