/**
 * 当前登录用户的自述接口，`AppProviders` 用它填用户上下文与权限位。
 *
 * 数据通道：会话 cookie → `currentUserId` → `users` 行 + `mal_admin_preview` cookie → 前端。
 * 边界：不回 `passwordHash`，也不返回任何其它用户的字段。
 */
import { ADMIN_PREVIEW_COOKIE } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { isLocalEdition } from "@/lib/server/deployment";
import { users } from "@markartland/db";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

/**
 * 读当前用户；没有会话（或用户行已不在）时返回 `{ user: null }`，不报 401。
 *
 * 鉴权：不需要登录——未登录是正常状态，客户端靠 `user: null` 判断。
 * 输入：无。
 * 输出：`{ user: { id, name, locale, role, canPreview, preview } }` 或 `{ user: null }`。
 * `role` 在管理员开启预览（`mal_admin_preview=1`）时降级成 `user`，让界面按普通用户渲染；
 * `canPreview` 只对「非本地发行的 admin」为真，本地/试用发行没有服务端可信边界，不给预览能力。
 * 副作用：首个请求会顺带跑一次账号引导（`currentUser` 里的 `initializeAccounts`，本地发行是空操作），
 * 可能建出初始管理员；除此之外只读。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ user: null });
  const { db } = serverContext();
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) return NextResponse.json({ user: null });
  const canPreview = user.role === "admin" && !isLocalEdition();
  const preview = canPreview && (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1";
  return NextResponse.json({
    user: {
      id: user.id,
      name: user.name,
      locale: user.locale,
      role: canPreview && !preview ? "admin" : "user",
      canPreview,
      preview,
    },
  });
}
