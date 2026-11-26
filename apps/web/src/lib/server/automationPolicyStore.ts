/**
 * 自动生产策略的**无上下文**读写实现：只依赖 `@muvka/db`、`@muvka/shared` 与 drizzle。
 *
 * 为什么单独一个文件：策略会被生成 worker、交付断言、路由与设置页读取，其中 `deliveryGateAssertion`
 * 被 `promoClipPipeline` 引用；如果它静态 import 带 `serverContext` 的门面，会形成
 * `promoClipPipeline → deliveryGateAssertion → automationPolicy → context → promoBatchOrchestrator →
 * promoBatchOrchestrator` 的模块循环（import 期崩溃）。本文件不 import `./context`，调用方必须显式传 db。
 *
 * 不变量：
 *   1. 行不存在时返回产品默认值（自动生产，除非部署用 `MUVKA_AUTOMATION_MODE=review` 回退）；
 *   2. 行内容坏了（非法 JSON / schema 不过）时回退到逐项人工确认，**不**猜测用户想要自动化；
 *   3. 写回时总是写完整 schema 对象，读时再按当前 schema 补默认值。
 * 门面（默认取进程单例 db）在 `./automationPolicy.ts`。
 */

import { type MuvkaDb, settings } from "@muvka/db";
import {
  AUTOMATION_POLICY_VERSION,
  type AutomationGates,
  type AutomationMode,
  type AutomationPolicy,
  AutomationPolicySchema,
  defaultAutomationPolicy,
  reviewAutomationPolicy,
} from "@muvka/shared";
import { eq } from "drizzle-orm";

/** 全局自动生产策略在 `settings` 表里的 key。 */
const KEY = "automation_policy";

/** 只读所需的最小 db 接口；worker / 断言路径用完整连接，测试可用内存库。 */
type PolicyDb = Pick<MuvkaDb, "select">;

/**
 * 读当前策略。
 *
 * 行不存在 → 产品默认（自动生产）；行内容损坏 → 逐项人工确认（自动化 fail-safe：
 * 读不懂策略时不做任何自动决定，而不是把用户的图自动换掉）。
 */
export function readAutomationPolicy(db: PolicyDb): AutomationPolicy {
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  if (!row) return defaultAutomationPolicy();
  try {
    const parsed = AutomationPolicySchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : reviewAutomationPolicy();
  } catch {
    return reviewAutomationPolicy();
  }
}

/** 读策略并只回答「这个门现在是否自动」；调用方大多数只需要这一个判断。 */
export function automationGateActive(gate: keyof AutomationGates, db: PolicyDb): boolean {
  const policy = readAutomationPolicy(db);
  return policy.mode === "auto" && policy.gates[gate] === "auto";
}

/** 当前是否为自动生产总模式。 */
export function automationActive(db: PolicyDb): boolean {
  return readAutomationPolicy(db).mode === "auto";
}

/** 设置补丁：允许只改 `mode` 或某个门，其余字段保持当前值。 */
export interface AutomationPolicyPatch {
  mode?: AutomationMode;
  gates?: Partial<AutomationGates>;
}

/**
 * 合并写回策略，返回写回后的完整对象。
 *
 * 每次写入都把 `version` 固定到当前策略版本：旧设置行升级后自动获得新版本号，
 * 自动决定理由里的版本因此不会引用一个已经不存在的判据。
 */
export function writeAutomationPolicy(patch: AutomationPolicyPatch, db: MuvkaDb): AutomationPolicy {
  const current = readAutomationPolicy(db);
  const merged = AutomationPolicySchema.parse({
    ...current,
    version: AUTOMATION_POLICY_VERSION,
    ...(patch.mode ? { mode: patch.mode } : {}),
    gates: { ...current.gates, ...(patch.gates ?? {}) },
  });
  const value = JSON.stringify(merged);
  db.insert(settings)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
  return merged;
}

/** 自动生产策略的只读视图（给设置页与状态条用）。 */
export interface AutomationPolicyView {
  policy: AutomationPolicy;
  /** 当前是否自动生产；页面据此显示「自动」/「逐项确认」与说明。 */
  active: boolean;
}

/** 读给设置页用的视图。 */
export function automationPolicyView(db: PolicyDb): AutomationPolicyView {
  const policy = readAutomationPolicy(db);
  return { policy, active: policy.mode === "auto" };
}
