/**
 * 账号、会话与密码的 owner：`users` 行的创建与提升、`auth_sessions` 的签发与吊销、cookie 会话读取。
 *
 * 数据通道：auth 路由、`currentUser` 的调用方 → 本模块 → `users`/`auth_sessions`/`settings`。
 * 边界：本模块只回答「当前是谁」；权限判定在 `adminGuard.ts`（系统管理员）与 `guard.ts`（项目归属）。
 * 不变量：
 *   1. 会话 token 只在签发时返回明文，库里只存 sha256；密码用 scrypt，存 `salt:hash` 形式。
 *   2. 管理员只以显式配置引导一次；已有角色、密码与旧引导标记保持不变。
 *   3. local/trial 发行不引导默认管理员，也拒绝创建 admin 角色。
 * 性能/时序：`resolveSessionToken` 每个请求都跑；`lastSeenAt` 每小时最多写一次。
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { type MarkArtLandDb, authSessions, settings, users } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq, gt, lt, or } from "drizzle-orm";
import { cookies } from "next/headers";
import { z } from "zod";
import { normalizedAccountName } from "./accountName";
export { normalizedAccountName } from "./accountName";
import { serverContext } from "./context";
import { isLocalEdition } from "./deployment";

const COOKIE = "mal_uid";
/** 会话有效期，单位秒（7 天）；`maxAge` 与 `expires` 都用它。 */
export const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
const SESSION_COOKIE_MAX_AGE_MS = SESSION_COOKIE_MAX_AGE_SECONDS * 1000;

/** 会话 cookie 的属性：HttpOnly、Secure、SameSite=Lax、path=/，有效期 7 天。 */
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    expires: new Date(now() + SESSION_COOKIE_MAX_AGE_SECONDS * 1000),
  };
}

/** 生成 `salt:hash` 密码串：16 字节随机盐 + 32 字节 scrypt 派生 key，都按 hex 编码。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 32).toString("hex")}`;
}

/**
 * 校验密码；存储串缺盐或缺 hash、或 hash 不是 32 字节时一律返回 false。
 *
 * 长度检查不能省：`Buffer.from(…, "hex")` 会在第一个非法十六进制对处静默截断，得到一个短 buffer，
 * `timingSafeEqual` 随即抛 "Input buffers must have the same byte length"。历史上坏掉的
 * legacy 凭证行因此让 `/auth/login` 与 `/auth/password` 返回 500，而不是干净的 `invalid_credentials`。
 */
export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  // 长度不符直接判失败，别让它走到 `timingSafeEqual` 抛错（原因见函数头注释）。
  if (expected.length !== candidate.length) return false;
  return timingSafeEqual(candidate, expected);
}

/** 安全角色；订阅等级 `free/plus/pro/ultra` 是另一套概念，见 `commerce.ts` 的 `Tier`。 */
export type UserRole = "admin" | "user";

/**
 * 注册与管理员建号的请求体 schema：`name` 先 NFKC + 去首尾空白再限 1..128 字符，
 * `password` 限 8..1024；`.strict()` 拒绝多余字段（含伪造的 `role`）。
 * 只做形状校验；重名由 `createUserByAdmin` 在事务里用归一后的名字判断。
 */
export const registrationBody = z
  .object({
    name: z
      .string()
      .transform((name) => name.normalize("NFKC").trim())
      .pipe(z.string().min(1).max(128)),
    password: z.string().min(8).max(1024),
  })
  .strict();
/**
 * 找出归一后同名的账号，返回全部匹配（多于一个由调用方决定怎么处理）。
 *
 * SQLite 做不了 NFKC，只能取全表在 JS 侧比较；单机部署账号量小，调用方都在登录或建号事务里。
 */
function matchingAccounts(name: string) {
  const key = normalizedAccountName(name);
  return serverContext()
    .db.select()
    .from(users)
    .all()
    .filter((user) => normalizedAccountName(user.name) === key);
}
/**
 * 以显式环境凭据首次引导服务端管理员；local/trial 发行直接返回。
 *
 * settings 里的 `accounts.bootstrap.server.v1` 是「只引导一次」的标记：标记已存在就什么都不做，
 * 所以后续启动不会改写角色或密码。没有标记但已有管理员时只补标记。
 * 空白配置不初始化；只有同时提供 MARKARTLAND_BOOTSTRAP_ADMIN_NAME/PASSWORD 才创建管理员。
 * 配置不完整/无效或归一名称已被占用时拒绝，绝不把普通账号提升为管理员，也不记录明文凭据。
 */
export function initializeAccounts() {
  const { db } = serverContext();
  if (isLocalEdition()) return;
  db.$client
    .transaction(() => {
      const key = "accounts.bootstrap.server.v1";
      if (db.select().from(settings).where(eq(settings.key, key)).get()) return;
      if (db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).get()) {
        db.insert(settings).values({ key, value: "initialized" }).run();
        return;
      }
      const name = process.env.MARKARTLAND_BOOTSTRAP_ADMIN_NAME ?? "";
      const password = process.env.MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD ?? "";
      if (!name && !password) return;
      const input = registrationBody.safeParse({ name, password });
      if (!input.success) throw new Error("invalid_admin_bootstrap");
      if (matchingAccounts(input.data.name).length)
        throw new Error("admin_bootstrap_account_exists");
      db.insert(users)
        .values({
          id: newId("usr"),
          name: input.data.name,
          passwordHash: hashPassword(input.data.password),
          role: "admin",
          locale: "zh",
          createdAt: now(),
        })
        .run();
      db.insert(settings).values({ key, value: "initialized" }).run();
    })
    .immediate();
}
/**
 * 登录入口：名字归一后必须恰好命中一个账号，否则与密码错误一样抛 `invalid_credentials`。
 *
 * 名字沿用 `loginOrRegister`，但登录不再注册账号（账号只能由注册接口或管理员创建）。
 * 会先跑一次 `initializeAccounts`，因此第一次登录会顺带完成服务端引导。
 */
export function loginOrRegister(name: string, password: string) {
  initializeAccounts();
  const matches = matchingAccounts(name);
  const existing = matches.length === 1 ? matches[0] : undefined;
  if (!existing || !verifyPassword(password, existing.passwordHash))
    throw new Error("invalid_credentials");
  return existing;
}

/**
 * 自助注册：body 走 `registrationBody`，角色固定为 `user`；重名抛 `user_exists`。
 * 调用方负责限流（注册接口与登录共用同一套登录限流键）。
 */
export function registerUser(raw: unknown) {
  const input = registrationBody.parse(raw);
  initializeAccounts();
  return createUserByAdmin(input.name, input.password, "user");
}

/**
 * 建号：名字/密码按注册 schema 校验，事务内查重后插入一行 `users`，返回新建的行。
 *
 * 只有此处能创建 `admin` 角色，且 local/trial 发行直接抛 `forbidden`；重名抛 `user_exists`。
 * 默认 locale 是 `en`（初始 Mark 管理员是 `zh`）。
 */
export function createUserByAdmin(name: string, password: string, role: UserRole = "user") {
  const input = registrationBody.parse({ name, password });
  z.enum(["admin", "user"]).parse(role);
  if (role === "admin" && isLocalEdition()) throw new Error("forbidden");
  const { db } = serverContext();
  return db.$client
    .transaction(() => {
      if (matchingAccounts(input.name).length) throw new Error("user_exists");
      const user = {
        id: newId("usr"),
        name: input.name,
        passwordHash: hashPassword(input.password),
        role,
        locale: "en",
        createdAt: now(),
      };
      db.insert(users).values(user).run();
      return user;
    })
    .immediate();
}

/** 会话 token 的存储形态：sha256 hex；库里不保存明文 token，泄露表也换不到会话。 */
function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 清掉再也认证不了的会话行（已过期或已吊销）。没有这一步 `auth_sessions` 只增不减：
 * 每次登录插一行，每次改密码把该用户所有行吊销后再插一行。只在签发时调用——那是表唯一新增行的时机。
 */
function purgeDeadSessions(db: ReturnType<typeof serverContext>["db"], timestamp: number): void {
  db.delete(authSessions)
    .where(or(lt(authSessions.expiresAt, timestamp), gt(authSessions.revokedAt, 0)))
    .run();
}

/**
 * 给已登录用户签发会话：先清理死行，再插入一行 `auth_sessions`，返回本次的明文 token。
 *
 * 明文只在这里返回一次，库里的 `tokenHash` 是它的 sha256；`expiresAt` = 签发时间 + 7 天。
 */
export function createSessionToken(userId: string): string {
  const { db } = serverContext();
  const token = randomBytes(32).toString("base64url");
  const timestamp = now();
  purgeDeadSessions(db, timestamp);
  db.insert(authSessions)
    .values({
      id: newId("aus"),
      tokenHash: hashSessionToken(token),
      userId,
      createdAt: timestamp,
      expiresAt: timestamp + SESSION_COOKIE_MAX_AGE_MS,
      revokedAt: 0,
      lastSeenAt: timestamp,
    })
    .run();
  return token;
}

/**
 * `lastSeenAt` 允许过期多久再被刷新。每个 API 调用都会解析会话，每次都写会让每个请求都多一次行更新，
 * 而这个列的精度没人依赖；1 小时的粒度足够区分活跃会话与废弃会话，成本是每小时一次写入。
 */
const LAST_SEEN_REFRESH_MS = 60 * 60 * 1000;

/**
 * 用 cookie 里的明文 token 换用户行：校验 sha256、未吊销、未过期，命中才返回用户。
 *
 * 返回 `null` 表示这个 token 无效（空、超长、查不到、已吊销或已过期），调用方按未登录处理。
 * 超长 token 直接拒绝，不对攻击者可控的长字符串做 hash。命中且 `lastSeenAt` 超过 1 小时才回写。
 */
export function resolveSessionToken(token: string): typeof users.$inferSelect | null {
  if (!token || token.length > 256) return null;
  const { db } = serverContext();
  const timestamp = now();
  const tokenHash = hashSessionToken(token);
  const row = db
    .select({ user: users, sessionId: authSessions.id, lastSeenAt: authSessions.lastSeenAt })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(
      and(
        eq(authSessions.tokenHash, tokenHash),
        eq(authSessions.revokedAt, 0),
        gt(authSessions.expiresAt, timestamp),
      ),
    )
    .get();
  if (!row) return null;
  if (timestamp - row.lastSeenAt >= LAST_SEEN_REFRESH_MS) {
    db.update(authSessions)
      .set({ lastSeenAt: timestamp })
      .where(eq(authSessions.id, row.sessionId))
      .run();
  }
  return row.user;
}

/** 吊销一个会话；幂等，只更新还处于活动状态的那一行，token 无效时什么也不做。 */
export function revokeSessionToken(token: string): void {
  if (!token || token.length > 256) return;
  const { db } = serverContext();
  db.update(authSessions)
    .set({ revokedAt: now() })
    .where(and(eq(authSessions.tokenHash, hashSessionToken(token)), eq(authSessions.revokedAt, 0)))
    .run();
}

/**
 * 吊销该用户所有活动会话；幂等。
 *
 * `db` 可选：传入事务句柄时与调用方在同一事务里，改密码必须这样用。
 */
export function revokeAllUserSessions(userId: string, db?: MarkArtLandDb): void {
  const resolvedDb = db ?? serverContext().db;
  resolvedDb
    .update(authSessions)
    .set({ revokedAt: now() })
    .where(and(eq(authSessions.userId, userId), eq(authSessions.revokedAt, 0)))
    .run();
}

/**
 * 改密码：immediate 事务里写新 hash 并吊销该用户所有活动会话，含当前这一个。
 *
 * 想让用户改完仍保持登录，调用方必须在返回后重新签发会话（密码接口就是先改再 `setSession`）；
 * 顺序反了会让新会话也被吊销。
 */
export function changeUserPassword(userId: string, newPassword: string): void {
  const { db } = serverContext();
  db.$client
    .transaction(() => {
      db.update(users)
        .set({ passwordHash: hashPassword(newPassword) })
        .where(eq(users.id, userId))
        .run();
      revokeAllUserSessions(userId, db);
    })
    .immediate();
}

/** 签发会话并写 cookie；只能在请求上下文（route handler / server action）里调用。 */
export async function setSession(userId: string): Promise<void> {
  (await cookies()).set(COOKIE, createSessionToken(userId), sessionCookieOptions());
}

/** 退出登录：吊销库里的会话行，并删掉会话 cookie 与管理员预览 cookie。 */
export async function clearSession(): Promise<void> {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  if (token) revokeSessionToken(token);
  store.delete(COOKIE);
  store.delete("mal_admin_preview");
}

/** 当前用户 id；未登录返回 `null`，是 {@link currentUser} 的 null 安全包装。 */
export async function currentUserId(): Promise<string | null> {
  return (await currentUser())?.id ?? null;
}

/**
 * 当前用户行；未登录返回 `null`。
 *
 * 会先跑 `initializeAccounts`，所以首个请求会顺带完成账号引导（local 发行是空操作）。
 * 每个调用都解析一次会话；需要同一请求内多次使用时调用方自己缓存。
 */
export async function currentUser(): Promise<typeof users.$inferSelect | null> {
  initializeAccounts();
  const token = (await cookies()).get(COOKIE)?.value;
  return token ? resolveSessionToken(token) : null;
}
