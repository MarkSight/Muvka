/**
 * 管理员预览开关：把「以普通用户视角浏览」记到 `mal_admin_preview` cookie 上。
 *
 * 数据通道：管理界面 → 本模块写 cookie → `requireSystemAdmin` 与 `/auth/me` 读它决定是否按普通用户
 * 处理。回读与判定都在 `adminGuard.ts`，本模块只负责写。
 * 边界：只在服务端可信边界内有效——本地/试用发行没有可信边界，`authorizeSystemAdmin` 一律拒绝。
 */
import { ADMIN_PREVIEW_COOKIE, authorizeSystemAdmin } from "@/lib/server/adminGuard";
import { currentUser } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 开/关管理员预览。
 *
 * 鉴权：`authorizeSystemAdmin`——未登录 401 `unauthorized`，非管理员、已在预览态或本地发行
 * 403 `forbidden`。
 * 输入：body 为本地 schema `{ enabled: boolean }`（`.strict()`）。
 * 输出：`{ ok: true }`。错误：400 `invalid_input`（附 `fields`）。
 * 副作用：写 `mal_admin_preview` cookie（`httpOnly`、`sameSite=lax`、`path=/`）；值 `1` 表示预览中。
 * 这不是安全边界本身，管理接口在预览态会各自再拒绝一次。
 */
export async function POST(req: Request) {
  const admin = authorizeSystemAdmin(await currentUser());
  if (!admin.ok) return admin.response;
  const parsed = z
    .object({ enabled: z.boolean() })
    .strict()
    .safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  (await cookies()).set(ADMIN_PREVIEW_COOKIE, parsed.data.enabled ? "1" : "0", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  });
  return NextResponse.json({ ok: true });
}
