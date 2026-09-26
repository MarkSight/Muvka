/**
 * 单份技能的读取、整文保存与启停。
 *
 * 数据通道：磁盘（内置库或用户目录 → `listSkills` 解析）→ 本路由 → 技能编辑器。
 * 隔离：读对任意已登录用户开放，写只给系统管理员；技能是全局资源，没有每用户副本。
 * 不变量：`GET` 回磁盘原文，`PUT` 是整文替换且必须带 frontmatter，`PATCH` 只改启停位、不写回
 * SKILL.md。
 */

import { readFileSync } from "node:fs";
import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { SKILL_MD_MAX_BYTES, listSkills, setSkillEnabled, writeSkill } from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ name: string }> };

/**
 * 读一份技能的元数据与 SKILL.md 原文。
 *
 * 鉴权与隔离：任意已登录用户；未登录 401 `unauthorized`，没有这个名字 404 `not_found`。
 * 成功返回 `{ skill, raw }`：`raw` 是磁盘原文，`skill` 里 `instructions` 置空——正文已经在 `raw`
 * 里，不必下两遍。
 * 副作用：只读；`listSkills` 会先重扫磁盘缓存。
 */
export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name } = await ctx.params;
  const skill = listSkills().find((s) => s.name === name);
  if (!skill) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const raw = readFileSync(skill.path, "utf8");
  return NextResponse.json({ skill: { ...skill, instructions: undefined }, raw });
}

/** 整文保存的 body；`raw` 与新建接口共用 `SKILL_MD_MAX_BYTES` 上限。 */
const PutBody = z.object({ raw: z.string().min(1).max(SKILL_MD_MAX_BYTES) });

/**
 * 整文保存一份 SKILL.md。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。保存内置技能不会写坏发行文件：同名保存写的
 * 是用户目录的影子文件，内置那份只被盖住。
 * 输入：body 为 `PutBody`。
 * 成功返回 `{ ok: true }`；schema 不合法 400 `invalid_input`（带 `fields`），没有 frontmatter
 * 400 `missing_frontmatter`，frontmatter 或正文不合法 400 `invalid_skill`（带 `message`）。
 * 副作用：写用户目录下的 `<name>/SKILL.md`（临时文件加重命名），写完重载缓存；内置库文件不改。
 */
export async function PUT(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name } = await ctx.params;
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (!/^---\n[\s\S]*?\n---/.test(parsed.data.raw)) {
    return NextResponse.json({ error: "missing_frontmatter" }, { status: 400 });
  }
  try {
    writeSkill(name, parsed.data.raw);
  } catch (err) {
    return NextResponse.json(
      { error: "invalid_skill", message: err instanceof Error ? err.message : "Invalid skill" },
      { status: 400 },
    );
  }
  return NextResponse.json({ ok: true });
}

const PatchBody = z.object({ enabled: z.boolean() });

/**
 * 启停一份技能。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）。
 * 输入：body 为 `PatchBody`（`enabled` 必填）。
 * 成功返回 `{ ok: true }`；schema 不合法 400 `invalid_input`（带 `fields`）。
 * 副作用：写 `skill_registry` 的启停位并同步内存里的技能源；首次写入会快照当时的描述、相对路径与
 * md5，之后再启停只改 `enabled` 与 `updatedAt`。不回写 SKILL.md，名字也不做 slug 校验——磁盘上
 * 解析不到的技能同样会先建一行启停位。
 */
export async function PATCH(req: Request, ctx: Params) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { name } = await ctx.params;
  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  setSkillEnabled(name, parsed.data.enabled);
  return NextResponse.json({ ok: true });
}
