import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { usageSummary } from "@/lib/server/usage";
import { NextResponse } from "next/server";

/**
 * Unified usage & billing metrics.
 * GET /api/usage?days=90            → global/system-level summary
 * GET /api/usage?projectId=…&days=… → project-level summary
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const projectId = url.searchParams.get("projectId") ?? undefined;
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 90));

  if (projectId) {
    const project = await requireProject(projectId);
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  return NextResponse.json({ summary: usageSummary(db, { projectId, days }) });
}
