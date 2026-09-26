/**
 * 登录限流：计数持久化在主库 `login_attempts`，服务重启后不归零。
 *
 * 每个登录/注册请求同时消耗三个维度：账号+IP 对、账号、IP；任一维度在窗口内达到阈值即整体拒绝，
 * 所以换账号爆破和换 IP 爆破都被挡住。阈值与窗口来自 `requestSecurity`：`LOGIN_ATTEMPT_LIMIT` 次 /
 * `LOGIN_ATTEMPT_WINDOW_MS` 毫秒；窗口从该维度第一次尝试起算，是固定窗口（不滑动）。
 * 触发后登录路由返回 429 `too_many_attempts` 并写一条 `login_rate_limited` 审计，注册路由只返回 429。
 * 键是字符串主键（见 `loginAttemptKeys`）：账户名走 `accountName` 的归一，IP 只 trim + 小写。
 */

import type { MarkArtLandDb } from "@markartland/db";
import { normalizedAccountName } from "./accountName";
import { serverContext } from "./context";
import { LOGIN_ATTEMPT_LIMIT, LOGIN_ATTEMPT_WINDOW_MS } from "./requestSecurity";

/** `login_attempts` 行的形状：`count` 是当前窗口内的尝试次数，`window_started_at` 单位 ms。 */
type AttemptRow = { key: string; count: number; window_started_at: number };

/** IP 维度的归一：只 trim 与小写。账户名不走这里——它必须用 {@link normalizedAccountName}。 */
function normalizeDimension(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

/** 账号+IP 对键，格式 `<归一账号>|<归一IP>`；改动格式等于让已有计数失效，与历史数据不兼容。 */
export function loginAttemptKey(username: string, ip: string): string {
  return `${normalizedAccountName(username)}|${normalizeDimension(ip)}`;
}

/** 账号维度键，`username:` 前缀；用于跨 IP 挡住同一账号的爆破。 */
export function loginUsernameAttemptKey(username: string): string {
  return `username:${normalizedAccountName(username)}`;
}

/** IP 维度键，`ip:` 前缀；用于挡住同一来源对多个账号的爆破。 */
export function loginIpAttemptKey(ip: string): string {
  return `ip:${normalizeDimension(ip)}`;
}

/** 一次请求要消耗的三个维度键，顺序固定：账号+IP 对、账号、IP。 */
export function loginAttemptKeys(username: string, ip: string): string[] {
  return [loginAttemptKey(username, ip), loginUsernameAttemptKey(username), loginIpAttemptKey(ip)];
}

/**
 * 消耗一次尝试额度：返回 `true` 表示本次已计入，`false` 表示已有限流维度命中、本次直接拒绝。
 *
 * 三个维度在一个同步事务里先读后写：任一方在窗口内 `count >= LOGIN_ATTEMPT_LIMIT` 就整体拒绝。
 * 命中限流时不写计数，所以持续锤不会把窗口往后推。窗口已过期的维度重置为 1，未过期的加 1。
 * 空 key 先被过滤，全部为空时返回 `false`（拒绝）。`timestamp` 单位 ms，测试可直接注入。
 */
export function consumeLoginAttempts(keys: string[], timestamp = Date.now()): boolean {
  const { db } = serverContext();
  const uniqueKeys = [...new Set(keys.filter((key) => key.length > 0))];
  if (uniqueKeys.length === 0) return false;
  return db.$client.transaction(() => {
    const select = db.$client.prepare(
      "SELECT key, count, window_started_at FROM login_attempts WHERE key = ?",
    );
    const rows = uniqueKeys.map((key) => select.get(key) as AttemptRow | undefined);
    if (
      rows.some(
        (row) =>
          row &&
          timestamp - row.window_started_at < LOGIN_ATTEMPT_WINDOW_MS &&
          row.count >= LOGIN_ATTEMPT_LIMIT,
      )
    ) {
      return false;
    }

    const replace = db.$client.prepare(
      "INSERT OR REPLACE INTO login_attempts (key, count, window_started_at) VALUES (?, 1, ?)",
    );
    const increment = db.$client.prepare(
      "UPDATE login_attempts SET count = count + 1 WHERE key = ?",
    );
    rows.forEach((row, index) => {
      const key = uniqueKeys[index];
      if (!row || timestamp - row.window_started_at >= LOGIN_ATTEMPT_WINDOW_MS)
        replace.run(key, timestamp);
      else increment.run(key);
    });
    return true;
  })();
}

/** 单键包装：只关心一个维度时用，语义同 {@link consumeLoginAttempts}。 */
export function consumeLoginAttempt(key: string, timestamp = Date.now()): boolean {
  return consumeLoginAttempts([key], timestamp);
}

/**
 * 登录成功后把 IP 维度退回 1 次（本次成功请求已消耗的那一次）。
 *
 * 只按 `attemptTime` 落在当前窗口的行退，不碰更早的失败累计——否则失败者只要成功一次就能清空
 * 来源侧计数，限流形同虚设。`attemptTime` 是本次请求开始的时间戳，单位 ms。
 */
export function refundSuccessfulLoginIp(ip: string, attemptTime: number): void {
  serverContext()
    .db.$client.prepare(
      "UPDATE login_attempts SET count = MAX(count - 1, 0) WHERE key = ? AND window_started_at <= ? AND window_started_at > ?",
    )
    .run(loginIpAttemptKey(ip), attemptTime, attemptTime - LOGIN_ATTEMPT_WINDOW_MS);
}

/**
 * 删除给定的计数行（一个或多个键），幂等；空数组直接返回。
 *
 * 登录成功的用法是清掉账号维度与账号+IP 对，IP 维度交给 `refundSuccessfulLoginIp` 单独退一次，
 * 这样同一个来源对别的账号的攻击记录不会被抹掉。
 */
export function resetLoginAttempts(keys: string | string[]): void {
  const { db } = serverContext();
  const values = [
    ...new Set((Array.isArray(keys) ? keys : [keys]).filter((key) => key.length > 0)),
  ];
  if (values.length === 0) return;
  db.$client.transaction(() => {
    const statement = db.$client.prepare("DELETE FROM login_attempts WHERE key = ?");
    for (const key of values) statement.run(key);
  })();
}

/**
 * 清掉窗口已过的计数行（周期性任务或启动时调用，见 `context.ts` 的启动修复）。
 *
 * `timestamp` 单位 ms；删除条件是 `window_started_at` 早于 `timestamp - LOGIN_ATTEMPT_WINDOW_MS`。
 * `db` 可选，不传则用进程单例。
 */
export function purgeExpiredLoginAttempts(timestamp = Date.now(), db?: MarkArtLandDb): void {
  const resolvedDb = db ?? serverContext().db;
  resolvedDb.$client
    .prepare("DELETE FROM login_attempts WHERE window_started_at < ?")
    .run(timestamp - LOGIN_ATTEMPT_WINDOW_MS);
}
