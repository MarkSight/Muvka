/**
 * 计费管理的读写入口：商务配置、账户调账与预占对账，只有系统管理员可用。
 *
 * 数据通道：管理页 → 本模块 → `commerce.ts`（配置写系统级 `settings` 行；调账与对账只追加
 * `credit_ledger` 凭证）→ 返回配置、未结算预占或账户视图。
 * 隔离（D-024）：配置行没有 userId，是系统行；调账显式针对 body 里的目标 `userId`，不是隐式旁路，
 * 凭证上记 `actor_id` 与理由，可追溯。管理员没有「改别人个人行而不留痕」的路径。
 * 授权：`requireSystemAdmin`；预览态或本地发行直接 403。
 */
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

/**
 * 读商务配置与当前可对账的预占。
 *
 * 鉴权：`requireSystemAdmin`，未登录 401 `unauthorized`，非管理员或预览态 403 `forbidden`。
 * 输入：无。
 * 输出：`{ config, reservations }`；`config` 是版本化配置（`settings` 键 `commerce.config.v1`，
 * 缺行时用默认值，行损坏会抛错而不是静默降级），`reservations` 最多 500 条未结算预占。
 * 副作用：无。
 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  return NextResponse.json({ config: commerceConfig(db), reservations: pendingReservations(db) });
}

/**
 * 三个写入口共用的校验与错误映射；`action` 决定调哪个 owner。
 *
 * 错误映射：zod 失败 400 `invalid_input`（附 `fields`）；owner 抛出的 `version_conflict` /
 * `idempotency_conflict` / `billing_request_active` 409，`not_found` 404；其它异常原样上抛。
 * 调账与对账都把当前管理员记成凭证的 `actor_id`。
 */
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
/**
 * 保存商务配置。
 *
 * 输入：body 为 `CommerceConfig`（`commerce.ts`），`version` 必须恰好是当前版本 + 1。
 * 输出：`{ ok: true }`。错误：400/409/404 见 {@link write}；版本不是 +1 时 409 `version_conflict`。
 * 副作用：覆盖 `settings` 里的系统级配置行，不做字段合并。
 */
export function PUT(req: Request) {
  return write(req, "config");
}

/**
 * 管理员调账：把 `AccountAdjustment.userId` 指向的账户余额调到目标值，并设置订阅 tier 与到期时间。
 *
 * 输入：body 为 `AccountAdjustment`（`commerce.ts`），`requestId` 是幂等键（8..128 字符）。
 * 输出：`{ ok: true }`。错误：目标用户不存在 404 `not_found`；同一 `requestId` 换了 metadata 时
 * 409 `idempotency_conflict`。
 * 副作用：向目标用户账本追加一条差额凭证（`kind = admin_adjustment`，记 `actor_id` 与理由），
 * 并更新 `account_plans`。幂等键是 `admin:<管理员 id>:<requestId>`，历史凭证不被改写。
 */
export function POST(req: Request) {
  return write(req, "account");
}

/**
 * 管理员对一个未结算预占做最终结算。
 *
 * 输入：body 为 `Reconciliation`（`commerce.ts`）：认定的实际用量 `units`、`reason`，
 * `failed: true` 表示全额释放。
 * 输出：`{ ok: true }`。错误：预占行不存在 404 `not_found`；仍不满足对账条件（任务还在跑、
 * 已有不确定凭证或未满 24 小时）409 `billing_request_active`。
 * 副作用：追加结算/释放凭证，`actor_id` 记当前管理员；不修改既有凭证。
 */
export function PATCH(req: Request) {
  return write(req, "reconcile");
}
