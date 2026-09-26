/**
 * 当前用户的账务概览：账户视图、计费配置、分页账本与集成状态。
 *
 * 鉴权与隔离：当前用户；账户与账本都按 userId 取数，没有读别人账本的入口。
 * 输入：query `offset`（账本分页起点，0..1000000，越界或非法 400 `invalid_input`）。
 * 输出：`{ account, config, ledger, integrations }`。
 * 边界：只读；凭证类状态只追加写、纠错写反向凭证，余额由凭证聚合得到（D-029）。
 */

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

/**
 * 读当前用户的账户、计费配置与一页账本。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。
 * 输入：query `offset`（默认 0，上限 1000000——账本固定一页 50 条，offset 只是窗口起点）。
 * 成功返回 `{ account, config, ledger, integrations }`；非法 offset 400 `invalid_input`（带 `fields`）。
 * 口径：`account.balance` 单位积分（由凭证聚合得到），`unlimited` 是按角色算出的能力、不落库，
 * `expiresAt` 是 epoch ms，null = 永不过期；`ledger` 按 `createdAt` 倒序取一页；`config` 只出套餐与
 * 价目，不含凭证；`integrations` 是外部集成的状态字符串（未配置用 `not_configured` 表示）。
 * 无副作用。
 */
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
