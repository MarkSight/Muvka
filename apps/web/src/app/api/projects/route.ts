import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { projects, scriptWorkspaces } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const rows = db.select().from(projects).where(eq(projects.userId, userId)).all();
  return NextResponse.json({ projects: rows });
}

const CreateBody = z.object({
  name: z.string().min(1),
  intro: z.string().default(""),
  genre: z.string().default(""),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
});

// Project-level planning workspaces. Episode scripts and production
// workspaces are created per script episode, not at project creation.
const SCRIPT_KINDS = ["skeleton", "strategy"] as const;

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = CreateBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const timestamp = now();
  const project = {
    id: newId("prj"),
    userId,
    name: parsed.data.name,
    intro: parsed.data.intro,
    genre: parsed.data.genre,
    episodeCount: parsed.data.episodeCount,
    episodeDurationSec: parsed.data.episodeDurationSec,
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
