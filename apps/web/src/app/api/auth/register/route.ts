/**
 * 自助注册入口。
 *
 * 数据通道：注册表单 → 本模块（限流 + 建号 + 签发会话）→ `auth.ts`（口令校验与建行）与
 * `auth_audit`（`registration`）。
 * 限流：与登录共用同一套键（账号+IP 对、账号、IP），所以在注册接口上的尝试也会计入登录限流；
 * 与登录路径不同，注册成功不重置也不退还计数。
 * 边界：角色固定为 `user`（body 里的 `role` 被 schema 拒绝）；口令细节归 `auth.ts`。
 */
import { registerUser, registrationBody, setSession } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { consumeLoginAttempts, loginAttemptKeys } from "@/lib/server/loginRateLimit";
import { clientIp, readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

/**
 * 注册一个新账号并直接登录。
 *
 * 鉴权：不需要登录。
 * 输入：body 为 `registrationBody`（`auth.ts`；`name` 先 NFKC 归一再去首尾空白，`.strict()` 拒绝
 * 多余字段，包括伪装的 `role`）。
 * 输出：201 `{ id, name, role: "user" }` 并写入会话 cookie（注册即登录）。
 * 错误：429 `too_many_attempts`（限流命中）；400 `invalid_input`（附 `fields`）；409 `user_exists`
 * （重名，含唯一约束冲突）；其它异常上抛。
 * 副作用：插入一行 `users`、写会话行与 cookie、写一条 `registration` 审计。
 */
export async function POST(req: Request) {
  const parsed = registrationBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const ip = clientIp(req);
  if (!consumeLoginAttempts(loginAttemptKeys(parsed.data.name, ip)))
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  try {
    const user = registerUser(parsed.data);
    await setSession(user.id);
    emitAuthAudit({ event: "registration", userId: user.id, username: user.name, ip });
    return NextResponse.json({ id: user.id, name: user.name, role: "user" }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message === "user_exists")
      return NextResponse.json({ error: "user_exists" }, { status: 409 });
    throw error;
  }
}
