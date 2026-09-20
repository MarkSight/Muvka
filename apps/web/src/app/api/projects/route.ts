import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createProject, listUserProjects } from "@/lib/server/dataObjects/projectCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ProjectCreateSchema, newId } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json(listUserProjects(db, userId));
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = ProjectCreateSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = createProject(
    db,
    { actor: "user", source: "api", operationId: newId("op") },
    { ...parsed.data, userId },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code === "invalid_relation" ? "invalid_project_type" : result.code },
      { status: 400 },
    );
  return NextResponse.json({ project: result.value });
}
