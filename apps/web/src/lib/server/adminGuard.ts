import type { users } from "@markartland/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { currentUser } from "./auth";
import { isLocalEdition } from "./deployment";

export const ADMIN_PREVIEW_COOKIE = "mal_admin_preview";

export type SystemAdminAuthorization =
  | { ok: true; user: typeof users.$inferSelect }
  | { ok: false; response: NextResponse };

export function authorizeSystemAdmin(
  user: typeof users.$inferSelect | null,
  preview = false,
): SystemAdminAuthorization {
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "unauthorized" }, { status: 401 }),
    };
  }
  if (user.role !== "admin" || preview || isLocalEdition()) {
    return {
      ok: false,
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    };
  }
  return { ok: true, user };
}

export async function requireSystemAdmin(): Promise<SystemAdminAuthorization> {
  return authorizeSystemAdmin(
    await currentUser(),
    (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1",
  );
}
