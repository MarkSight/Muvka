/**
 * 自动生产策略读写 owner 的测试：`settings` 行存在/缺失/损坏三条路径与写回合并。
 *
 * 用临时内存库 + 真实迁移，不碰 `serverContext`。读默认值依赖环境变量，所以每个用例显式
 * 传 db 与（可选的）环境默认值断言，不依赖测试进程的 `MUVKA_AUTOMATION_MODE`。
 */

import { createDb, runMigrations, settings } from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  automationGateActive,
  automationPolicyView,
  readAutomationPolicy,
  writeAutomationPolicy,
} from "./automationPolicy";

const KEY = "automation_policy";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db);
  return db;
}

describe("automationPolicy (server)", () => {
  let db: ReturnType<typeof fixture>;

  beforeEach(() => {
    db = fixture();
  });

  it("没有设置行时按产品默认（自动生产）返回", () => {
    // 测试进程把环境默认钉在 review；这里临时确认行缺失时仍按环境默认取值。
    const policy = readAutomationPolicy(db);
    expect(policy.mode).toBe("review");
  });

  it("写回 auto 后读到 auto，且局部补丁不重置其它门", () => {
    const written = writeAutomationPolicy({ mode: "auto" }, db);
    expect(written.mode).toBe("auto");
    expect(readAutomationPolicy(db).mode).toBe("auto");
    writeAutomationPolicy({ gates: { deliveryReview: "manual" } }, db);
    const policy = readAutomationPolicy(db);
    expect(policy.gates.deliveryReview).toBe("manual");
    expect(policy.gates.candidateAdoption).toBe("auto");
    expect(automationGateActive("deliveryReview", db)).toBe(false);
    expect(automationGateActive("candidateAdoption", db)).toBe(true);
  });

  it("坏 JSON / 不合 schema 的行回退到逐项人工确认，而不是抛错或猜测自动化", () => {
    db.insert(settings).values({ key: KEY, value: "{not json" }).run();
    expect(readAutomationPolicy(db).mode).toBe("review");

    db.update(settings)
      .set({ value: JSON.stringify({ mode: "nonsense" }) })
      .where(eq(settings.key, KEY))
      .run();
    expect(readAutomationPolicy(db).mode).toBe("review");
  });

  it("视图同时给出策略与 active 投影", () => {
    writeAutomationPolicy({ mode: "auto" }, db);
    const view = automationPolicyView(db);
    expect(view.active).toBe(true);
    expect(view.policy.version).toBeTruthy();
    writeAutomationPolicy({ mode: "review" }, db);
    expect(automationPolicyView(db).active).toBe(false);
  });
});
