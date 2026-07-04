import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveCreatableScenario } from "@/lib/server/scenarios";
import { projects, scriptWorkspaces } from "@markartland/db";
import { ProjectCreateSchema, newId, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const rows = db.select().from(projects).where(eq(projects.userId, userId)).all();
  return NextResponse.json({
    projects: rows.filter((project) => project.deletedAt === 0),
    trashedProjects: rows.filter((project) => project.deletedAt > 0),
  });
}

// Project-level planning workspaces. Episode scripts and production
// workspaces are created per script episode, not at project creation.
const SCRIPT_KINDS = ["skeleton", "strategy"] as const;

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = ProjectCreateSchema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  // Creation gate (D6): only published scenarios with at least one stage.
  if (!resolveCreatableScenario(db, parsed.data.projectType)) {
    return NextResponse.json({ error: "invalid_project_type" }, { status: 400 });
  }
  const timestamp = now();
  const project = {
    id: newId("prj"),
    userId,
    name: parsed.data.name,
    intro: parsed.data.intro,
    projectType: parsed.data.projectType,
    artStyle: parsed.data.artStyle,
    directorStyleId: parsed.data.directorStyleId,
    genre: parsed.data.genre,
    episodeCount: parsed.data.episodeCount,
    episodeDurationSec: parsed.data.episodeDurationSec,
    videoRatio: parsed.data.videoRatio,
    imageQuality: parsed.data.imageQuality,
    defaultTextModel: parsed.data.defaultTextModel,
    defaultImageModel: parsed.data.defaultImageModel,
    defaultVideoModel: parsed.data.defaultVideoModel,
    defaultTtsModel: parsed.data.defaultTtsModel,
    deletedAt: 0,
    purgeMediaKinds: "[]",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(projects).values(project).run();

  // The fixed planning workspaces exist from project creation on.
  for (const kind of SCRIPT_KINDS) {
    db.insert(scriptWorkspaces)
      .values({ id: newId("sws"), projectId: project.id, kind, updatedAt: timestamp })
      .run();
  }

  return NextResponse.json({ project });
}
