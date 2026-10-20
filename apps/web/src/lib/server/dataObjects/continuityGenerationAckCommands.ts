/**
 * 目标级连贯性确认记忆：按项目与目标在 settings 保存已明确接受的问题指纹。
 *
 * 数据通道：生成消费者 → 本命令 → settings；不创建任务、不改变问题或准入等级。
 * 指纹由服务端实时准入产生；重复写同一目标幂等，项目隔离在读取目标之后完成。
 * 被 ownershipPolicy.test.ts 按源码文本扫描。
 */
import { type DbTransaction, type MuvkaDb, settings } from "@muvka/db";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { domainFailure, domainSuccess } from "./contracts";

const ACK_PREFIX = "continuity-generation-ack:";

const Ack = z
  .object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    actor: z.string().trim().min(1),
    reason: z.string().trim().min(1),
  })
  .strict();

/** JSON 编码复合身份，避免项目或目标 id 含分隔符时串用记忆。 */
export function continuityGenerationAckKey(
  projectId: string,
  targetKind: string,
  targetId: string,
): string {
  return `${ACK_PREFIX}${JSON.stringify([projectId, targetKind, targetId])}`;
}

/** 无记录或记录形状失效均表示未确认；数据库读取错误不伪装成命中。 */
export function readContinuityGenerationAck(db: MuvkaDb, key: string) {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  if (!row) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    return null;
  }
  const parsed = Ack.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** 仅保存严格、可归因的确认；写入失败返回明确错误，调用方不能声称已经记住。 */
export function writeContinuityGenerationAck(db: MuvkaDb, key: string, input: z.input<typeof Ack>) {
  const parsed = Ack.safeParse(input);
  if (!key.startsWith(ACK_PREFIX) || !parsed.success)
    return domainFailure("invalid_input", "Invalid continuity confirmation");
  try {
    db.insert(settings)
      .values({ key, value: JSON.stringify(parsed.data) })
      .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(parsed.data) } })
      .run();
    return domainSuccess(parsed.data);
  } catch {
    return domainFailure("operation_failed", "Continuity confirmation could not be saved");
  }
}

/** 跟随项目彻底清除确认记录；不触达其他项目，即使 id 包含 SQL 通配符。 */
export function purgeProjectContinuityGenerationAcks(
  db: MuvkaDb | DbTransaction,
  projectId: string,
): void {
  const prefix = `${ACK_PREFIX}${JSON.stringify([projectId]).slice(0, -1)},`;
  db.delete(settings).where(sql`substr(${settings.key}, 1, ${prefix.length}) = ${prefix}`).run();
}
