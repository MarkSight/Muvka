/**
 * 当前用户按模型类别（text/image/video/tts/transcription）显式选定的默认模型。
 *
 * 鉴权与隔离：当前用户；默认值按 userId 投影到专属 settings key，读写都只碰自己那一行。
 * 边界：显式默认只影响解析链的第一跳（个人连接 → 系统连接），不引入项目级层
 * （D-024；见 docs/fixlog/20260622-模型解析折叠为单一全局默认.md）。
 * 不变量：写入口必须校验目标定义对该用户可见、所选层里连接已启用、模型在这条连接上合法——
 * 不存永远解析不到的默认。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  OwnerModelSourceError,
  clearPersonalModelDefault,
  personalDefaultForKind,
  setPersonalModelDefault,
} from "@/lib/server/personalModels";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ModelKind } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const KINDS = ["text", "image", "video", "tts", "transcription"] as const;

/**
 * 读五类模型的显式默认。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。
 * 成功返回 `{ defaults }`，五类各一条或 null——null 表示没设过，调用方继续走全局解析链；
 * 清空默认等于删除条目，两者不可区分也不需区分。
 * 无副作用。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  const defaults = Object.fromEntries(
    KINDS.map((kind) => [kind, personalDefaultForKind(db, userId, kind)]),
  );
  return NextResponse.json({ defaults });
}

const PutBody = z
  .object({
    kind: ModelKind,
    providerId: z.string().min(1).max(128),
    modelName: z.string().min(1).max(256),
    /** 默认取哪一层的连接：`user` = 用户自己的连接，`system` = 共享的官方连接。 */
    scope: z.enum(["user", "system"]),
  })
  .strict();

/**
 * 保存或替换某一类模型的默认选择。
 *
 * 鉴权与隔离：当前用户；不可见或他人的 provider 一律按 `unknown_provider` 404 处理。
 * 输入：body 为 `PutBody`（strict）。
 * 成功返回 `{ ok: true }`；连接未启用 400 `connection_not_enabled`；模型在这条连接上不合法
 * 400 `model_not_available`；个人定义不接受 `scope: system`（记下也永远解析不到）→ 404。
 * 副作用：整行改写这一类默认，其余类别原值保留；同值重写幂等。
 */
export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  try {
    setPersonalModelDefault(db, userId, parsed.data);
  } catch (error) {
    if (error instanceof OwnerModelSourceError) {
      const status = error.code === "unknown_provider" ? 404 : 400;
      return NextResponse.json({ error: error.code }, { status });
    }
    throw error;
  }
  return NextResponse.json({ ok: true });
}

/**
 * 清除某一类模型的显式默认，让该类回到全局解析链。
 *
 * 鉴权与隔离：当前用户。输入：query `kind`，非法值 400 `invalid_kind`。
 * 成功返回 204 无 body；幂等，没设过也返回 204。
 */
export async function DELETE(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const kind = ModelKind.safeParse(new URL(req.url).searchParams.get("kind"));
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });

  const { db } = serverContext();
  clearPersonalModelDefault(db, userId, kind.data);
  return new NextResponse(null, { status: 204 });
}
