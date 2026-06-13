import { settings } from "@markartland/db";
import { type AgentSettings, AgentSettingsSchema } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { serverContext } from "./context";

const KEY = "agent_settings";

export function readAgentSettings(): AgentSettings {
  const { db } = serverContext();
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return AgentSettingsSchema.parse(row ? JSON.parse(row.value) : {});
}

export function writeAgentSettings(patch: Partial<AgentSettings>): AgentSettings {
  const merged = { ...readAgentSettings(), ...patch };
  const { db } = serverContext();
  db.insert(settings)
    .values({ key: KEY, value: JSON.stringify(merged) })
    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(merged) } })
    .run();
  return merged;
}
