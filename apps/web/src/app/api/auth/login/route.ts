/**
 * 登录入口：请求体校验、三维度限流、建会话，并把每次结果写进认证审计。
 *
 * 边界：登录不再自动注册账号（账号只能由注册接口或管理员创建）；口令校验细节归 `auth.ts` 的
 * `loginOrRegister`，本模块不碰。
 * 不变量：三个限流维度（账号+IP 对、账号、IP）任一在窗口内超限即整体拒绝，且命中限流时不写计数，
 * 所以持续攻击不会把窗口往后推。
 * 顺序：先限流判定再校验口令；登录成功后账号与账号+IP 维度的计数清零，IP 维度只退回本次成功
 * 消耗的那一次（5xx/失败累计不被抹掉）。
 */
import { loginOrRegister, setSession } from "@/lib/server/auth";
import { emitAuthAudit } from "@/lib/server/authAudit";
import {
  consumeLoginAttempts,
  loginAttemptKeys,
  loginIpAttemptKey,
  refundSuccessfulLoginIp,
  resetLoginAttempts,
} from "@/lib/server/loginRateLimit";
import {
  LOGIN_BODY_MAX_BYTES,
  RequestBodyError,
  clientIp,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { loginBody } from "./body";

/**
 * 登录并签发会话。
 *
 * 鉴权：本身不需要登录，靠口令校验与限流把关。IP 取 `clientIp`，默认是 `127.0.0.1`，只有运维
 * 显式信任代理时才读转发头。
 * 输入：body 为 `loginBody`（`./body.ts`），上限 `LOGIN_BODY_MAX_BYTES`（16 KiB）；超限或
 * Content-Type 不对时按 `RequestBodyError` 原样回其 code 与状态。
 * 输出：`{ id, name, locale }` 并写入会话 cookie。
 * 错误：429 `too_many_attempts`（限流命中，附审计事件 `login_rate_limited`）；401
 * `invalid_credentials`；403 `registration_closed`；400 `invalid_input`（附 `fields`）；
 * 500 `server_error`（其它异常，细节只进服务端日志）。
 * 副作用：写会话行与 cookie；写 `auth_audit`（成功、失败、限流各一类）；成功后重置部分限流计数。
 */
export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  const parsed = loginBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const ip = clientIp(req);
  const attemptKeys = loginAttemptKeys(parsed.data.name, ip);
  const attemptTime = Date.now();
  if (!consumeLoginAttempts(attemptKeys, attemptTime)) {
    emitAuthAudit({ event: "login_rate_limited", username: parsed.data.name, ip });
    return NextResponse.json({ error: "too_many_attempts" }, { status: 429 });
  }
  try {
    const user = loginOrRegister(parsed.data.name, parsed.data.password);
    await setSession(user.id);
    // 登录成功只清账号维度的计数；IP 维度单独退回本次那一次，否则同一个来源对别的账号的
    // 失败累计会被一次成功登录抹掉。
    resetLoginAttempts(attemptKeys.filter((key) => key !== loginIpAttemptKey(ip)));
    refundSuccessfulLoginIp(ip, attemptTime);
    emitAuthAudit({ event: "login_success", username: user.name, userId: user.id, ip });
    return NextResponse.json({ id: user.id, name: user.name, locale: user.locale });
  } catch (err) {
    if (err instanceof Error && err.message === "invalid_credentials") {
      emitAuthAudit({
        event: "login_failure",
        username: parsed.data.name,
        ip,
        detail: "invalid_credentials",
      });
      return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
    }
    if (err instanceof Error && err.message === "registration_closed") {
      emitAuthAudit({
        event: "login_failure",
        username: parsed.data.name,
        ip,
        detail: "registration_closed",
      });
      return NextResponse.json({ error: "registration_closed" }, { status: 403 });
    }
    console.error("[login] login failed:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
