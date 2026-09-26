/**
 * 退出登录入口。
 *
 * 数据通道：`auth.ts` 的会话 owner（吊销会话行、清 cookie）+ `auth_audit`（只在确实有登录用户时记录）。
 * 边界：不做重定向，会话清理完就返回；跳由前端负责。
 */
import { clearSession, currentUser } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { NextResponse } from "next/server";

/**
 * 退出当前会话：吊销库里的会话行并删掉会话 cookie 与管理员预览 cookie。
 *
 * 鉴权：不需要登录。
 * 输入：无。
 * 输出：`{ ok: true }`。
 * 副作用：写 `auth_audit` 一条 `logout`（只在原本有登录用户时）；未登录时也返回 200，幂等。
 */
export async function POST() {
  const user = await currentUser();
  await clearSession();
  if (user) {
    emitAuthAudit({ event: "logout", username: user.name, userId: user.id });
  }
  return NextResponse.json({ ok: true });
}
