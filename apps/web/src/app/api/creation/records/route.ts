import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { listPrivateGenerationRecords } from "@/lib/server/dataObjects/generationRequestCommands";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 我的空间 · 记录: every generation of the caller's private creation space,
 * across sessions, newest first. Read-only; ownership is server-derived.
 */
const QuerySchema = z
  .object({
    status: z.enum(["all", "active", "succeeded", "failed"]).default("all"),
    q: z.string().max(200).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(30),
  })
  .strict();

export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const parsed = QuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db } = serverContext();
  const result = listPrivateGenerationRecords(db, userId, {
    status: parsed.data.status,
    query: parsed.data.q,
    cursor: parsed.data.cursor,
    limit: parsed.data.limit,
  });
  if (!result.ok) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  return NextResponse.json(result.page);
}
