/**
 * 认证与限流审计流水：登录成功/失败、被限流、退出、改密、注册都写进主库的 `auth_audit` 表。
 *
 * 数据通道：auth 路由 → `emitAuthAudit` → `auth_audit`（raw SQL）；管理员读取走 `listAuthAudit`。
 * 边界与取舍：
 *   1. 永不抛错：审计失败被吞掉，不能反过来打断认证流程。
 *   2. 同步写入（better-sqlite3）：认证事件低频，O(1) 插入在请求路径上可忽略。
 *   3. 只追加，不改不删；额度用满也不清理，`listAuthAudit` 只读最近若干条。
 * 表结构由 `packages/db/src/migrate.ts` 的 `ensureSecuritySchema` 补建，不在 drizzle schema 里。
 */

import { newId, now } from "@markartland/shared";
import { serverContext } from "./context";

/** 认证生命周期事件；`login_rate_limited` 由登录与注册路由在限流命中时写入。 */
export type AuthAuditEvent =
  | "login_success"
  | "login_failure"
  | "login_rate_limited"
  | "logout"
  | "password_change"
  | "registration";

/** 一条待写入的审计记录；所有可选字段缺省写 NULL。 */
export interface AuthAuditEntry {
  event: AuthAuditEvent;
  /** 尝试的账号名（失败事件也记）；不得放密码或 token。 */
  username?: string | null;
  /** 已识别的用户 id；失败与限流事件通常没有。 */
  userId?: string | null;
  /** 客户端 IP，来源见 `requestSecurity.clientIp`；默认恒为 127.0.0.1。 */
  ip?: string | null;
  /** 失败原因 code（如 `invalid_credentials`）；不放敏感内容。 */
  detail?: string | null;
}

/**
 * 追加一条审计；同步写主库。
 *
 * 任何异常（表缺失、库只读、写失败）都被吞掉，所以调用方不能靠它判断审计是否落库，
 * 也不能用它做认证决策。
 */
export function emitAuthAudit(entry: AuthAuditEntry): void {
  try {
    const { db } = serverContext();
    db.$client
      .prepare(
        `INSERT INTO auth_audit (id, ts, event, username, user_id, ip, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId("aad"),
        now(),
        entry.event,
        entry.username ?? null,
        entry.userId ?? null,
        entry.ip ?? null,
        entry.detail ?? null,
      );
  } catch {
    // 观察者隔离：审计失败不得打断认证流程。
  }
}

/**
 * 读最近的审计条目，按 `ts` 倒序。
 *
 * `limit` 超过 500 时按 500 处理（不报错）；查询出错返回空数组，让管理员页面显示为空而不是 500。
 * `ts` 单位毫秒。
 */
export function listAuthAudit(limit = 100): Array<{
  id: string;
  ts: number;
  event: string;
  username: string | null;
  userId: string | null;
  ip: string | null;
  detail: string | null;
}> {
  try {
    const { db } = serverContext();
    return db.$client
      .prepare("SELECT * FROM auth_audit ORDER BY ts DESC LIMIT ?")
      .all(Math.min(limit, 500)) as Array<{
      id: string;
      ts: number;
      event: string;
      username: string | null;
      userId: string | null;
      ip: string | null;
      detail: string | null;
    }>;
  } catch {
    return [];
  }
}
