import { requireSystemAdmin } from "@/lib/server/adminGuard";
import {
  adjustAccount,
  commerceConfig,
  pendingReservations,
  reconcileReservation,
  saveCommerceConfig,
} from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { ZodError } from "zod";

export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  return NextResponse.json({ config: commerceConfig(db), reservations: pendingReservations(db) });
}
async function write(req: Request, action: "config" | "account" | "reconcile") {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  const raw = await readJsonBodyOrNull(req);
  try {
    if (action === "config") saveCommerceConfig(db, raw);
    else if (action === "account") adjustAccount(db, admin.user.id, raw);
    else reconcileReservation(db, admin.user.id, raw);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof ZodError)
      return NextResponse.json(
        { error: "invalid_input", fields: error.flatten() },
        { status: 400 },
      );
    if (
      error instanceof Error &&
      ["version_conflict", "idempotency_conflict", "not_found", "billing_request_active"].includes(
        error.message,
      )
    )
      return NextResponse.json(
        { error: error.message },
        { status: error.message === "not_found" ? 404 : 409 },
      );
    throw error;
  }
}
export function PUT(req: Request) {
  return write(req, "config");
}
export function POST(req: Request) {
  return write(req, "account");
}
export function PATCH(req: Request) {
  return write(req, "reconcile");
}
