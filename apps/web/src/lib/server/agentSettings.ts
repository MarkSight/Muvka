/**
 * 读写全局 agent 设置（`settings` 表里的一行 JSON）。
 *
 * 边界：不是项目级配置，所有项目共用一份；写入是读-改-写，没有并发保护（同进程内的调用是同步的）。
 */

import { settings } from "@markartland/db";
import { type AgentSettings, AgentSettingsSchema } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { serverContext } from "./context";

/** 全局 agent 设置的 settings key；不是项目级配置，所有项目共用一份。 */
const KEY = "agent_settings";

/** 读全局 agent 设置；行不存在或字段缺失时由 schema 补默认值，坏 JSON 会直接抛错而不是静默用默认值。 */
export function readAgentSettings(): AgentSettings {
  const { db } = serverContext();
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return AgentSettingsSchema.parse(row ? JSON.parse(row.value) : {});
}

/**
 * 合并写回：在已读设置上覆盖补丁字段，整对象序列化后按 key upsert，并返回合并结果。
 * 调用方传 undefined 的字段会被覆盖成 undefined（对象展开的语义），所以补丁应当是完整字段值。
 */
export function writeAgentSettings(patch: Partial<AgentSettings>): AgentSettings {
  const merged = { ...readAgentSettings(), ...patch };
  const { db } = serverContext();
  db.insert(settings)
    .values({ key: KEY, value: JSON.stringify(merged) })
    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(merged) } })
    .run();
  return merged;
}
