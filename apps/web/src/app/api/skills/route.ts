import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  SKILL_MD_MAX_BYTES,
  buildSkillTree,
  listSkillDiagnostics,
  listSkills,
  writeSkill,
} from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const loadedSkills = listSkills();
  const skills = loadedSkills.map(({ instructions, ...meta }) => ({
    ...meta,
    searchText: [meta.name, meta.description, meta.execution, instructions].join("\n"),
  }));
  return NextResponse.json({
    skills,
    tree: buildSkillTree(loadedSkills),
    diagnostics: listSkillDiagnostics(),
  });
}

const CreateBody = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  description: z.string().min(1).max(2048),
  execution: z.enum(["inject", "subagent"]).default("inject"),
  instructions: z.string().min(1).max(SKILL_MD_MAX_BYTES),
});

export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { name, description, execution, instructions } = parsed.data;
  const raw = `---\nname: ${name}\ndescription: ${description}\nexecution: ${execution}\n---\n\n${instructions}\n`;
  try {
    writeSkill(name, raw);
  } catch (err) {
    return NextResponse.json(
      { error: "invalid_skill", message: err instanceof Error ? err.message : "Invalid skill" },
      { status: 400 },
    );
  }
  return NextResponse.json({ ok: true, name });
}
