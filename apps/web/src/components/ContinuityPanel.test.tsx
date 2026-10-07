import { cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 连续性面板「技术详情」折叠区的展示验收（F-131，与 F-124 同一做法）：
 * 原始诊断码与内部 id（shot / track）不得作为可见文字出现，原始码走三语白话，id 收进「复制 ID」。
 * 用静态渲染读 HTML：折叠区内容在 `details` 里照样会进标记，所以按可见文本剥掉 `data-*` 属性后断言。
 */

const harness = vi.hoisted(() => ({ dictionary: {} as Record<string, string> }));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: "en", t: harness.dictionary, setLocale: vi.fn() }),
}));
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(async () => true), dialog: null }),
}));
vi.mock("@/lib/api", () => ({ api: vi.fn(async () => ({})) }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, isError: false, error: null }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === "continuity"
      ? {
          data: {
            continuity: { policy: "manual", enforcement: "warn", version: 1, bindings: [] },
          },
          isLoading: false,
          isError: false,
        }
      : {
          data: {
            audit: {
              status: "blocked",
              items: [
                {
                  code: "continuity_state_conflict",
                  status: "blocked",
                  shotId: "sb_0123456789abcdef",
                  reason: "server reason",
                  remediation: "server repair",
                },
                {
                  code: "continuity_state_conflict",
                  status: "blocked",
                  trackId: "trk_fedcba9876543210",
                  reason: "server reason",
                  remediation: "server repair",
                },
                // 真实形态：天气 / 时间 / 服装 / 受伤类单对象发现没有 shotId / trackId。
                {
                  code: "continuity_weather_mismatch",
                  status: "warning",
                  reason: "weather reason",
                  remediation: "weather repair",
                },
              ],
            },
          },
          isLoading: false,
          isError: false,
        },
}));

import { ContinuityPanel } from "@/components/ContinuityPanel";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";

/** 去掉标签与属性后的可见文本。 */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

describe("ContinuityPanel 技术详情", () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.stubGlobal("React", React);
    harness.dictionary = DICTIONARIES.en;
  });

  it("技术详情无原始码与 sb_ id、提供复制 ID", () => {
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    const text = visibleText(html);
    expect(text).not.toContain("continuity_state_conflict");
    expect(text).not.toContain("sb_0123456789abcdef");
    expect(text).not.toContain("trk_fedcba9876543210");
    expect(html).toContain('data-copy-id="sb_0123456789abcdef"');
    expect(html).toContain('data-copy-id="trk_fedcba9876543210"');
    expect(text).toContain(DICTIONARIES.en.visualContinuityCopyId);
  });

  it("zh 下技术详情可见文字无英文自由文本，原文点开后才出现", () => {
    harness.dictionary = DICTIONARIES.zh;
    const { container } = render(<ContinuityPanel projectId="project-a" episodeId="episode-a" />);
    expect(container.textContent).not.toContain("server reason");
    expect(container.textContent).not.toContain("server repair");
    const buttons = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent === DICTIONARIES.zh.deliveryGateOriginalText,
    );
    expect(buttons).toHaveLength(3);
    fireEvent.click(buttons[0] as HTMLElement);
    expect(container.textContent).toContain("server reason");
    expect(container.textContent).toContain("server repair");
  });

  it("无主体 id 的发现不显示复制 ID，也不重复一遍标题行", () => {
    const { container } = render(<ContinuityPanel projectId="project-a" episodeId="episode-a" />);
    const items = [...container.querySelectorAll("details details li")];
    expect(items).toHaveLength(3);
    const noId = items.find((li) => li.querySelector("[data-copy-id]") === null);
    expect(noId).toBeDefined();
    // 唯一的可见内容是「原文」折叠按钮：与标题完全重复的第一行已去掉。
    expect(noId?.textContent).toBe(DICTIONARIES.en.deliveryGateOriginalText);
    // 有 id 的两条保持现状：标题行 + 复制 ID。
    expect(items.filter((li) => li.querySelector("[data-copy-id]") !== null)).toHaveLength(2);
  });
});
