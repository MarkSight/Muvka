import type { users } from "@markartland/db";
import { NextResponse } from "next/server";
import { currentUser } from "./auth";

export type SystemAdminAuthorization =
  | { ok: true; user: typeof users.$inferSelect }
  | { ok: false; response: NextResponse };

export function authorizeSystemAdmin(
  user: typeof users.$inferSelect | null,
): SystemAdminAuthorization {
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "unauthorized" }, { status: 401 }),
    };
  }
  if (user.role !== "admin") {
    return {
      ok: false,
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    };
  }
  return { ok: true, user };
}

export async function requireSystemAdmin(): Promise<SystemAdminAuthorization> {
  return authorizeSystemAdmin(await currentUser());
}
