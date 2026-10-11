/** 重试 / 重新生成的产品语义（成片后续改进 §7A Q5）：三类状态的判定、文案与三语完整性。 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import {
  batchRetryMessage,
  latestVideoFailureReason,
  regenerateCreditsConfirm,
  retryActionLabel,
  retryConfirm,
  retryKindOf,
} from "./retryPolicy";

const LOCALES: Locale[] = ["en", "zh", "ja"];
const NEW_KEYS = [
  "retryFree",
  "retryDuplicateTitle",
  "retryDuplicateConfirm",
  "retryDuplicateConfirmLabel",
  "regenerateCreditsConfirm",
  "retryDuplicateBatchNote",
] as const;

describe("retryKindOf", () => {
  it("未发出（comfy_submission_not_delivered）是免费重试", () => {
    expect(retryKindOf("[comfy_submission_error] [comfy_submission_not_delivered] refused")).toBe(
      "free",
    );
  });
  it("无法确认（comfy_submission_unconfirmed）有重复风险", () => {
    expect(retryKindOf("[comfy_submission_unconfirmed] gateway 404")).toBe("duplicate_risk");
  });
  it("其他失败与空原因是普通重试", () => {
    expect(retryKindOf("provider_error: boom")).toBe("plain");
    expect(retryKindOf(null)).toBe("plain");
    expect(retryKindOf(undefined)).toBe("plain");
  });
});

describe("文案与确认框", () => {
  it.each(LOCALES)("%s：三类按钮文案各不相同", (locale) => {
    const t = DICTIONARIES[locale];
    expect(retryActionLabel("free", t)).toBe(t.retryFree);
    expect(retryActionLabel("duplicate_risk", t)).toBe(t.queueRetry);
    expect(retryActionLabel("plain", t)).toBe(t.queueRetry);
    expect(t.retryFree).not.toBe(t.queueRetry);
  });

  it("只有重复风险需要确认；免费与普通重试不弹框", () => {
    const t = DICTIONARIES.en;
    expect(retryConfirm("free", t)).toBeNull();
    expect(retryConfirm("plain", t)).toBeNull();
    expect(retryConfirm("duplicate_risk", t)?.message).toBe(t.retryDuplicateConfirm);
  });

  it.each(LOCALES)("%s：新增词条非空且不等于键名", (locale) => {
    const t = DICTIONARIES[locale] as unknown as Record<string, string>;
    for (const key of NEW_KEYS) {
      expect(typeof t[key]).toBe("string");
      expect(t[key]?.trim()).toBeTruthy();
      expect(t[key]).not.toBe(key);
    }
  });

  it("重复风险文案写明可能重复生成同一镜头；重新生成文案写明再次消耗积分", () => {
    expect(DICTIONARIES.zh.retryDuplicateConfirm).toContain("可能重复生成同一镜头");
    expect(DICTIONARIES.zh.regenerateCreditsConfirm).toContain("再次消耗积分");
    expect(DICTIONARIES.zh.retryFree).toBe("重试（不扣费）");
    expect(DICTIONARIES.en.regenerateCreditsConfirm).toMatch(/credits again/i);
    expect(regenerateCreditsConfirm(DICTIONARIES.en).message).toBe(
      DICTIONARIES.en.regenerateCreditsConfirm,
    );
  });
});

describe("latestVideoFailureReason", () => {
  const base = { type: "video_generation", relatedObject: { kind: "video_track", id: "t1" } };
  it("取该轨最新一条终态成片任务；最新是成功则没有失败", () => {
    expect(
      latestVideoFailureReason(
        [
          {
            ...base,
            state: "failed",
            failureReason: "[comfy_submission_unconfirmed] x",
            createdAt: 1,
          },
          {
            ...base,
            state: "failed",
            failureReason: "[comfy_submission_not_delivered] y",
            createdAt: 2,
          },
        ],
        "t1",
      ),
    ).toContain("not_delivered");
    expect(
      latestVideoFailureReason(
        [
          {
            ...base,
            state: "failed",
            failureReason: "[comfy_submission_unconfirmed] x",
            createdAt: 1,
          },
          { ...base, state: "succeeded", createdAt: 2 },
        ],
        "t1",
      ),
    ).toBeNull();
  });
  it("别的轨与别的任务类型不算", () => {
    expect(
      latestVideoFailureReason(
        [
          {
            ...base,
            relatedObject: { kind: "video_track", id: "t2" },
            state: "failed",
            failureReason: "a",
          },
        ],
        "t1",
      ),
    ).toBeNull();
    expect(
      latestVideoFailureReason(
        [{ ...base, type: "prompt_generation", state: "failed", failureReason: "a" }],
        "t1",
      ),
    ).toBeNull();
  });
});

describe("batchRetryMessage", () => {
  const t = DICTIONARIES.en;
  it("选中项含可能重复的失败时追加提醒，否则原样返回", () => {
    expect(batchRetryMessage("base", ["x", "[comfy_submission_unconfirmed] y"], t)).toBe(
      `base

${t.retryDuplicateBatchNote}`,
    );
    expect(batchRetryMessage("base", ["[comfy_submission_not_delivered] y", null], t)).toBe("base");
  });
});
