/**
 * 一份随包资源的内容读取、写入与删除，路径是技能包内的相对路径。
 *
 * 数据通道：用户技能目录（写入前先影子化）→ `lib/server/skills` 的资源读写函数 → 本路由 →
 * 技能编辑器。
 * 隔离：技能是全局资源，没有每用户副本——读对任意已登录用户开放，写只给系统管理员。
 * 不变量：路径只能落在 `scripts`/`references`/`assets` 三个目录下（`validatedResourceParts`
 * 统一校验越界与穿越）；删除只动用户目录那一份，内置库里的同名资源不受影响。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  SKILL_RESOURCE_MAX_BYTES,
  deleteSkillResource,
  readSkillResource,
  writeSkillResource,
} from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ name: string; path: string[] }> };

/** 写入的 body；`content` 是文本内容，单位字节、上限 5 MiB。 */
const PutBody = z.object({ content: z.string().max(SKILL_RESOURCE_MAX_BYTES) });

/** 把 catch-all 的路径段拼成技能包内的相对路径；段的合法性由资源读写函数自己校验。 */
function resourcePath(parts: string[]): string {
  return parts.join("/");
}

/**
 * 读一份随包资源的内容。
 *
 * 鉴权与隔离：任意已登录用户；未登录 401 `unauthorized`。
 * 成功返回 `{ content }`（UTF-8 文本）；文件不在 404 `not_found`，技能名或路径非法 400
 * `invalid_resource`（带 `message`）。
 * 无副作用。
 */
export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name, path } = await ctx.params;
  try {
    const content = readSkillResource(name, resourcePath(path));
    if (content === null) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ content });
  } catch (err) {
    return NextResponse.json(
      {
        error: "invalid_resource",
        message: err instanceof Error ? err.message : "Invalid resource",
      },
      { status: 400 },
    );
  }
}

/**
 * 写一份随包资源。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。
 * 输入：body 为 `PutBody`；路径参数 `name` + catch-all `path`。
 * 成功返回 `{ ok: true }`；schema 不合法 400 `invalid_input`（带 `fields`），路径非法 400
 * `invalid_resource`（带 `message`）。
 * 副作用：先给技能在用户目录建一份影子副本，再把内容原子写入（临时文件加重命名）并重载缓存——
 * 否则资源会挂在一个只存在于内置库的技能上，下次扫描时不被认识。
 */
export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name, path } = await ctx.params;
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    writeSkillResource(name, resourcePath(path), parsed.data.content);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: "invalid_resource",
        message: err instanceof Error ? err.message : "Invalid resource",
      },
      { status: 400 },
    );
  }
}

/**
 * 删一份随包资源。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。
 * 成功返回 `{ ok: true }`；文件不在 404 `not_found`，路径非法 400 `invalid_resource`（带 `message`）。
 * 副作用：只删用户目录里的副本，内置库的同名资源保留；删完重载缓存。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name, path } = await ctx.params;
  try {
    if (!deleteSkillResource(name, resourcePath(path))) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: "invalid_resource",
        message: err instanceof Error ? err.message : "Invalid resource",
      },
      { status: 400 },
    );
  }
}
