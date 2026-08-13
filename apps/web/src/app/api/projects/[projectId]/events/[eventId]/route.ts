import { serverContext } from "@/lib/server/context";
import {
  type ChapterEventPatchInput,
  patchChapterEvent,
} from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { PatchBody } from "./contract";

type Params = { params: Promise<{ projectId: string; eventId: string }> };

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, eventId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const body = await readJsonBodyOrNull(req);
  const parsed = PatchBody.safeParse(body);
  if (!parsed.success) {
    const hasScoreError = Array.isArray(body)
      ? false
      : Boolean(
          body &&
            typeof body === "object" &&
            [
              "mainPlotRelevance",
              "informationDensity",
              "emotionalIntensity",
              "adaptationValue",
            ].some((field) => field in body),
        );
    return NextResponse.json(
      { error: hasScoreError ? "score_out_of_range" : "invalid_action" },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const event = patchChapterEvent(
    db,
    projectId,
    eventId,
    parsed.data as ChapterEventPatchInput,
    Date.now(),
  );
  if (!event) return NextResponse.json({ error: "event_not_found" }, { status: 404 });
  return NextResponse.json({ event });
}
