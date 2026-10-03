/**
 * 修改当前登录用户的密码。
 *
 * 数据通道：账号设置 → 本模块（校验旧口令）→ `auth.ts` 的 `changeUserPassword` 与 `setSession` →
 * `auth_audit` 记录 `password_change`。
 * 不变量：改密在同一个事务里吊销该用户全部活动会话，所以必须先改密、再重新签发会话，顺序反了
 * 新会话也会被吊销（见 `auth.ts` 的说明）。
 * 边界：本模块不保存也不回显口令；新旧口令的校验与散列都在 `auth.ts`。
 * 限流：在口令散列前按稳定用户 ID 与 IP 分别消耗预算（与登录同阈值/窗口），成功也计数；
 * 任一维度耗尽即回 429 `too_many_attempts`，改名、换 IP 或登录成功都不会重置改密预算。
 */
import { changeUserPassword, currentUser, setSession, verifyPassword } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import { serverContext } from "@/lib/server/context";
import { consumeLoginAttempts } from "@/lib/server/loginRateLimit";
import {
  LOGIN_BODY_MAX_BYTES,
  RequestBodyError,
  clientIp,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(8).max(1024),
});

/**
 * 修改当前用户的密码，需要先给出旧密码。
 *
 * 鉴权：`currentUser`，未登录 401 `unauthorized`；旧密码不对 401 `invalid_credentials`；用户 ID
 * 或 IP 预算耗尽时在校验旧密码前返回 429 `too_many_attempts`。
 * 输入：body 为 `Body`（本文件内定义，不导出），上限 `LOGIN_BODY_MAX_BYTES`（16 KiB）。
 * 输出：`{ ok: true }`。
 * 错误：400 `invalid_input`（附 `fields`）；读取失败时 400 `invalid_json`（登录接口是原样透传
 * `RequestBodyError`，这里把其它读错也归成 JSON 问题）。
 * 副作用：改密码行并吊销该用户所有活动会话（含当前会话），随后重新签发一个新会话让调用方保持
 * 登录；写一条 `password_change` 审计；有效请求预先消耗独立的改密预算。
 */
export async function PATCH(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const ip = clientIp(req);
  // 在读预算前获得写锁，多个 SQLite 连接也不能同时读到剩余的同一额度。
  const admitted = serverContext()
    .db.$client.transaction(() =>
      consumeLoginAttempts([`password:user:${user.id}`, `password:ip:${ip}`]),
    )
    .immediate();
  if (!admitted) {
    emitAuthAudit({ event: "login_rate_limited", username: user.name, userId: user.id, ip });
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  }

  if (!verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  changeUserPassword(user.id, parsed.data.newPassword);
  // 改密已吊销包括当前会话在内的全部会话，这里重新签发一个，避免调用方被踢下线。
  await setSession(user.id);
  emitAuthAudit({ event: "password_change", username: user.name, userId: user.id });
  return NextResponse.json({ ok: true });
}
