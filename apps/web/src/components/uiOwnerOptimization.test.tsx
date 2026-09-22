import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MediaLightbox } from "./MediaLightbox";
import { MediaPreview } from "./MediaPreview";
import { TaskMetadata, formatRecordTime } from "./TaskMetadata";
import { continuityFindingLabel, groupContinuityFindings } from "./continuityPresentation";
import { connectionPresentation } from "./settings/connectionPresentation";

const harness = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});

describe("regression: 全局界面信息与预览（2026-09-11）", () => {
  it.each(["en", "zh", "ja"] as const)("%s 时间记录、预览与配置状态真实渲染", (locale) => {
    harness.locale = locale;
    const t = DICTIONARIES[locale];
    const metadata = renderToStaticMarkup(
      <TaskMetadata
        task={{ createdAt: Date.UTC(2026, 8, 11, 8), startTime: null, endTime: null }}
      />,
    );
    expect(metadata).toContain(t.uiCreatedAt);
    expect(metadata).toContain(t.taskStart);
    expect(metadata).toContain(t.uiEndedAt);
    expect(metadata).toContain(t.uiNotRecorded);
    expect(metadata).toContain("2026");
    const preview = renderToStaticMarkup(
      <MediaLightbox
        projectId="p"
        src="/image.png"
        kind="image"
        ratio="9:16"
        title="画面"
        prompt={"长提示词".repeat(1000)}
        onClose={() => {}}
      />,
    );
    expect(preview).toContain('class="h-full w-full object-contain"');
    expect(preview).toContain("<details");
    expect(preview).toContain(t.close);
    const missing = renderToStaticMarkup(
      <MediaLightbox projectId="p" src={null} kind="image" ratio="9:16" onClose={() => {}} />,
    );
    expect(missing).toContain(t.uiPreviewFailed);
    const state = connectionPresentation(undefined, undefined, t);
    expect(state).toMatchObject({
      configuration: t.notConfigured,
      enabled: t.uiConnectionDisabled,
      test: t.uiConnectionNotTested,
      connected: false,
    });
  });
  it("旧数据和非法时间不伪造时间，epoch 0 仍有效", () => {
    expect(formatRecordTime(Number.NaN, "zh", "未记录")).toBe("未记录");
    expect(formatRecordTime(undefined, "zh", "未记录")).toBe("未记录");
    expect(formatRecordTime(0, "zh", "未记录")).not.toBe("未记录");
  });
  it("缩略图默认完整显示，显式裁切仍生效，失败生成不显示旧图", () => {
    const props = {
      projectId: "p",
      src: "image.png",
      kind: "image" as const,
      ratio: "9:16",
      state: "succeeded",
    };
    expect(renderToStaticMarkup(<MediaPreview {...props} />)).toContain("object-contain");
    expect(renderToStaticMarkup(<MediaPreview {...props} viewport="square" />)).toContain(
      "aspect-ratio:1",
    );
    expect(renderToStaticMarkup(<MediaPreview {...props} fit="cover" />)).toContain("object-cover");
    expect(renderToStaticMarkup(<MediaPreview {...props} state="failed" />)).not.toContain("<img");
  });
  it("同类连贯性问题合并但每个对象和不同严重程度均保留", () => {
    const a = {
      code: "continuity_missing_image",
      status: "blocked",
      shotId: "a",
      reason: "missing",
      remediation: "generate",
    };
    const items = [a, { ...a, shotId: "b" }, { ...a, status: "warning", shotId: "c" }];
    const grouped = groupContinuityFindings(items);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.items.map((item) => item.shotId)).toEqual(["a", "b"]);
    expect(items).toHaveLength(3);
    for (const t of Object.values(DICTIONARIES)) {
      expect(continuityFindingLabel(t, a.code)).toBe(t.ui_continuity_missing_image);
      expect(continuityFindingLabel(t, "unknown")).toBe(t.uiContinuityUnknown);
    }
  });
  it("检测与启用独立，修改后的 unknown 优先于旧检测", () => {
    const t = DICTIONARIES.zh;
    const config = { enabled: false, setKeys: ["baseUrl"], lastTestOk: true };
    expect(connectionPresentation(config, undefined, t)).toMatchObject({
      test: t.connected,
      enabled: t.uiConnectionDisabled,
    });
    expect(connectionPresentation(config, "unknown", t).test).toBe(t.uiConnectionNotTested);
    expect(connectionPresentation({ ...config, lastTestOk: false }, undefined, t).test).toBe(
      t.disconnected,
    );
  });
  it("三语言键集合一致且新增文案不是英文回退", () => {
    expect(Object.keys(DICTIONARIES.zh).sort()).toEqual(Object.keys(DICTIONARIES.en).sort());
    expect(Object.keys(DICTIONARIES.ja).sort()).toEqual(Object.keys(DICTIONARIES.en).sort());
    expect(DICTIONARIES.zh.workspaceSupport).toBe("工作助手");
    expect(DICTIONARIES.ja.uiWordCount).toBe("文字数");
    expect(DICTIONARIES.zh.uiExtendChaptersCount).toBe("追加章节数");
    expect(DICTIONARIES.zh.uiExtendChaptersUnit).toBe("章");
    expect(DICTIONARIES.zh.uiAgentWelcomeHeading).toBe("智能创作助手");
    expect(DICTIONARIES.zh.uiJumpToHeading).toBe("目录跳转");
  });
  it("技能显示名称在各语系正确映射并在未知技能时平稳回退", async () => {
    const { skillItemTitle } = await import("./../app/p/[projectId]/skills/skillDisplay");
    expect(skillItemTitle("chapter-event-extraction", "zh")).toBe("章节事件提取");
    expect(skillItemTitle("chapter-event-extraction", "en")).toBe("Chapter Event Extraction");
    expect(skillItemTitle("chapter-event-extraction", "ja")).toBe("章イベント抽出");
    expect(skillItemTitle("unknown-custom-skill", "zh")).toBe("unknown-custom-skill");
  });
  it("任务模型名称脱敏清洗 openai-compatible 前缀", async () => {
    const { formatTaskModel } = await import("./TaskMetadata");
    expect(formatTaskModel("openai-compatible::deepseek-chat")).toBe("deepseek-chat");
    expect(formatTaskModel("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(formatTaskModel(null)).toBe("—");
    expect(formatTaskModel("")).toBe("—");
  });
});
