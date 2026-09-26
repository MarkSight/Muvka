/**
 * 技能清单的读取与新建：管理页列出全部技能，管理员新建一份 SKILL.md。
 *
 * 数据通道：磁盘发现根（内置库 + 用户目录）→ `lib/server/skills` 的内存缓存 → 本路由 → 技能管理页。
 * 隔离：技能是全局资源，没有按用户切分的口径——签了会话就能读，写只给系统管理员。
 * 边界：加载、校验与写盘都在 `lib/server/skills`，本路由只做鉴权、schema 与错误形状。
 * 不变量：`searchText` 是专供界面搜索的拼接字段，不下发给模型，也不回写磁盘。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { currentUserId } from "@/lib/server/auth";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  SKILL_MD_MAX_BYTES,
  buildSkillTree,
  listSkillDiagnostics,
  listSkills,
  writeSkill,
} from "@/lib/server/skills";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 列出全部技能、目录树与加载诊断。
 *
 * 鉴权与隔离：任意已登录用户；未登录 401 `unauthorized`。
 * 成功返回 `{ skills, tree, diagnostics }`：`skills` 每条含元数据与拼接出的 `searchText`，
 * 不含 `instructions` 正文（正文只在单份技能的读取接口里出）；`tree` 是管理页的目录视图；
 * `diagnostics` 是加载期发现的问题。
 * 副作用：只读；`listSkills` 会先按磁盘重扫缓存。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const loadedSkills = listSkills();
  const skills = loadedSkills.map(({ instructions, ...meta }) => ({
    ...meta,
    searchText: [meta.name, meta.description, meta.execution, instructions].join("\n"),
  }));
  return NextResponse.json({
    skills,
    tree: buildSkillTree(loadedSkills),
    diagnostics: listSkillDiagnostics(),
  });
}

const CreateBody = z.object({
  /** 技能 slug：只允许小写字母、数字与连字符，这一条同时是防目录穿越的校验。 */
  name: z.string().regex(/^[a-z0-9-]+$/),
  /** 给模型看的描述，上限 2048 字符。 */
  description: z.string().min(1).max(2048),
  /** 执行方式：`inject` 注入提示词，`subagent` 交给子代理；缺省 `inject`。 */
  execution: z.enum(["inject", "subagent"]).default("inject"),
  /** SKILL.md 正文；这里按字符数限到 `SKILL_MD_MAX_BYTES`，落盘前 `writeSkill` 再按 UTF-8 字节数复查。 */
  instructions: z.string().min(1).max(SKILL_MD_MAX_BYTES),
});

/**
 * 新建一份技能：把表单拼成带 frontmatter 的 SKILL.md 写进用户技能目录。
 *
 * 鉴权与隔离：只允许系统管理员（`requireSystemAdmin`）；未登录 401 `unauthorized`，非管理员 403
 * `forbidden`。
 * 输入：body 为 `CreateBody`。
 * 成功返回 `{ ok: true, name }`；schema 不合法 400 `invalid_input`（带 `fields`），写盘校验不过
 * （名字非法、超过上限、frontmatter 解析失败）400 `invalid_skill`（带 `message`）。
 * 副作用：写用户目录下的 `<name>/SKILL.md`（临时文件加重命名），随后重载缓存；内置库文件不动，
 * 同名内置技能从此被用户目录的影子文件覆盖。
 */
export async function POST(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { name, description, execution, instructions } = parsed.data;
  const raw = `---\nname: ${name}\ndescription: ${description}\nexecution: ${execution}\n---\n\n${instructions}\n`;
  try {
    writeSkill(name, raw);
  } catch (err) {
    return NextResponse.json(
      { error: "invalid_skill", message: err instanceof Error ? err.message : "Invalid skill" },
      { status: 400 },
    );
  }
  return NextResponse.json({ ok: true, name });
}
