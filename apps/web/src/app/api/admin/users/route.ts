/**
 * 用户管理的读入口与建号入口，只有系统管理员可用。
 *
 * 数据通道：管理页 → 本模块 → `auth.ts` 的 `createUserByAdmin`（建号）与 `commerce.ts` 的
 * `accountCommerce`（每行的余额/订阅视图）→ 列表或新建行。
 * 隔离（D-024）：`users` 是系统级表，列表不按 userId 过滤——它本来就是跨用户的管理视图；
 * 但响应里不含 `passwordHash`，也没有任何「以某用户身份写入」的旁路。
 * 授权：`requireSystemAdmin`；预览态或本地发行直接 403。
 */
import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { createUserByAdmin } from "@/lib/server/auth";
import { accountCommerce } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { users } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z
  .object({
    name: z.string().trim().min(1).max(128),
    password: z.string().min(8).max(1024),
    role: z.enum(["admin", "user"]).default("user"),
  })
  .strict();

/**
 * 分页列出用户，每行附带余额与订阅视图。
 *
 * 鉴权：`requireSystemAdmin`，未登录 401 `unauthorized`，非管理员或预览态 403 `forbidden`。
 * 输入：query `offset`（0..1,000,000，缺省 0）；offset 非法 400 `invalid_input`（附 `fields`）。
 * 输出：`{ users }`，每页固定 50 条，按 `createdAt`、`id` 升序；行里去掉 `passwordHash`，并合并
 * `accountCommerce` 的 `balance` / `tier` / `unlimited` / `expiresAt`。不返回总数，客户端靠
 * 「不足 50 条」判断到底。
 * 副作用：无。
 */
export async function GET(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .safeParse(new URL(req.url).searchParams.get("offset") ?? 0);
  if (!offset.success)
    return NextResponse.json(
      { error: "invalid_input", fields: offset.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const rows = db
    .select()
    .from(users)
    .orderBy(users.createdAt, users.id)
    .limit(50)
    .offset(offset.data)
    .all();
  return NextResponse.json({
    users: rows.map(({ passwordHash: _passwordHash, ...user }) => ({
      ...user,
      ...accountCommerce(db, user.id),
    })),
  });
}

/**
 * 管理员建号。
 *
 * 鉴权：`requireSystemAdmin`（未登录 401，非管理员或预览态 403）。
 * 输入：body 为 `Body`（本文件内定义，不导出，`.strict()` 拒绝多余字段）。口令只交给
 * `createUserByAdmin`，本层不读取也不回显。
 * 输出：201 `{ user }`；用户行已去掉 `passwordHash`，`locale` 由 `auth.ts` 固定为 `en`。
 * 错误：400 `invalid_input`（附 `fields`）；409 `user_exists`（重名，含唯一约束冲突）。
 * 副作用：插入一行 `users`。只有这个接口能创建 `admin` 角色。
 */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const { passwordHash: _passwordHash, ...user } = createUserByAdmin(
      parsed.data.name,
      parsed.data.password,
      parsed.data.role,
    );
    return NextResponse.json({ user }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "user_exists" || error.message.includes("UNIQUE"))
    ) {
      return NextResponse.json({ error: "user_exists" }, { status: 409 });
    }
    throw error;
  }
}
