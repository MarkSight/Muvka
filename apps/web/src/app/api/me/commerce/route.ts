import { currentUserId } from "@/lib/server/auth";
import {
  COMMERCE_INTEGRATIONS,
  accountCommerce,
  accountLedger,
  commerceConfig,
} from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { NextResponse } from "next/server";
import { z } from "zod";

export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .safeParse(new URL(req.url).searchParams.get("offset") ?? 0);
  if (!offset.success)
    return NextResponse.json(
      { error: "invalid_input", fields: offset.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  return NextResponse.json({
    account: accountCommerce(db, userId),
    config: commerceConfig(db),
    ledger: accountLedger(db, userId, offset.data),
    integrations: COMMERCE_INTEGRATIONS,
  });
}
