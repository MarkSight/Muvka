import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { usageSummary } from "@/lib/server/usage";
import { NextResponse } from "next/server";

/**
 * Unified usage & billing metrics (D-009 isolation):
 * - ?projectId=…  → that project's summary; only its OWNER may read it.
 * - ?scope=system → global summary; admins only (explicit scope — no
 *                   accidental global reads).
 * - neither       → the signed-in user's own cross-project summary.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const projectId = url.searchParams.get("projectId") ?? undefined;
  const scope = url.searchParams.get("scope") ?? undefined;
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 90));

  if (projectId) {
    const userId = await currentUserId();
    if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const project = await requireProject(projectId);
    // Another user's project must not even be revealed to exist, so the
    // owner check maps to 404 instead of 403.
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const { db } = serverContext();
    return NextResponse.json({ summary: usageSummary(db, { projectId, days }) });
  }

  if (scope === "system") {
    const admin = await requireSystemAdmin();
    if (!admin.ok) return admin.response;
    const { db } = serverContext();
    return NextResponse.json({ summary: usageSummary(db, { days }) });
  }

  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  return NextResponse.json({ summary: usageSummary(db, { ownerId: userId, days }) });
}
