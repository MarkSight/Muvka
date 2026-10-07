/**
 * 媒体画框的呈现契约（T-E02-F03-006，`docs/design-rules/DESIGN.md` §7.3 / §7.6 / §7.8，
 * 即该文档的 D-014 / D-015 / D-017；「失败不挂载媒体元素」是该文档的 D-002）。
 *
 * 为什么用 `renderToStaticMarkup` 而不是运行时时序断言：这里钉的是画框的可观察输出（类名与
 * 结构），行为本身已由 `mediaFailureView.test.ts`（纯决策函数）与 `uiOwnerOptimization.test.tsx`
 * （既有静态渲染 tripwire）覆盖，本文件只做加法，不改它们。
 * token 单一来源：`apps/web/src/app/tokens.css`；`--mal-media-*` 取值见视觉规范 §2.5。
 */

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MediaPreview } from "./MediaPreview";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: dicts.en }) };
});

const t = DICTIONARIES.en;

/** 默认渲染一张已生成的竖幅图，每个用例只覆盖它关心的那个 prop。 */
function render(overrides: Partial<Parameters<typeof MediaPreview>[0]> = {}) {
  return renderToStaticMarkup(
    <MediaPreview
      projectId="p"
      src="image.png"
      kind="image"
      ratio="9:16"
      state="succeeded"
      alt="asset"
      {...overrides}
    />,
  );
}

function frameClassesOf(html: string): string[] {
  // 画框是唯一带 letterbox 底色的元素，按这个特征定位。
  const match = html.match(/class="([^"]*bg-letterbox[^"]*)"/);
  if (!match?.[1]) throw new Error(`no letterbox frame in markup: ${html.slice(0, 400)}`);
  return match[1].split(/\s+/).filter(Boolean);
}

describe("§7.3 frame tiers (D-014)", () => {
  it("defaults to the inner 8px radius so existing callers keep today's geometry", () => {
    // 不传 `frame` 是既有调用方依赖的契约：改动前画框在调用方给的盒子上是 `rounded-md`（6px），
    // §5.1 把容器内的媒体画框迁到 inner 档（8px，即 `rounded-lg`）。
    const classes = frameClassesOf(render());
    expect(classes).toContain("rounded-lg");
    expect(classes).not.toContain("rounded-xl");
    expect(classes).not.toContain("rounded-keycap");
  });

  it("maps each tier to its §7.3 radius (micro 4 / compact 8 / card 8 / stage 12)", () => {
    expect(frameClassesOf(render({ frame: "micro" }))).toContain("rounded-keycap");
    expect(frameClassesOf(render({ frame: "compact" }))).toContain("rounded-lg");
    expect(frameClassesOf(render({ frame: "card" }))).toContain("rounded-lg");
    expect(frameClassesOf(render({ frame: "stage" }))).toContain("rounded-xl");
  });

  it("keeps the frame's letterbox ground and project aspect regardless of tier", () => {
    for (const frame of [undefined, "micro", "compact", "card", "stage"] as const) {
      const html = render(frame ? { frame } : {});
      expect(html).toContain("bg-letterbox");
      expect(html).toContain("aspect-ratio");
    }
  });

  it("keeps `square` viewports at 1:1 exactly as before", () => {
    expect(render({ viewport: "square" })).toContain("aspect-ratio:1");
  });

  it("never renders `object-fill`, and stays `contain` for review tiers", () => {
    for (const frame of ["compact", "card", "stage"] as const) {
      const html = render({ frame });
      expect(html).toContain("object-contain");
      expect(html).not.toContain("object-fill");
    }
  });

  it("still honours an explicit `cover` for non-review surfaces", () => {
    // CreationCandidateCard 传 `fit="cover"` 且已冻结，必须继续可用。
    expect(render({ fit: "cover" })).toContain("object-cover");
  });
});

describe("§7.8 media states (D-017) — one frame size, no jump", () => {
  it("mounts no media element when the generation failed, even with a src (D-002)", () => {
    const html = render({ state: "failed" });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<audio");
    expect(html).not.toContain('src="');
    expect(html).toContain('data-testid="media-failure-notice"');
    expect(html).toContain(t.mediaGenerationFailed);
  });

  it("keeps a src-holding failure picture-less too (no stale frame)", () => {
    const html = render({ kind: "video", state: "failed" });
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
  });

  it("keeps audio failures picture-less as well", () => {
    const html = render({ kind: "audio", state: "failed" });
    expect(html).not.toContain("<audio");
    expect(html).toContain('data-testid="media-failure-notice"');
  });

  it("renders every non-media state inside the same letterbox frame", () => {
    // 未生成 / 排队 / 生成中 / 加载中与媒体态共用同一个画框盒子，状态切换不会引起布局跳动。
    const succeeded = frameClassesOf(render({ state: "succeeded" }));
    for (const state of ["idle", "queued", "generating", "succeeded"]) {
      const classes = frameClassesOf(render({ state, src: null }));
      expect(classes).toEqual(succeeded);
    }
  });

  it("labels the not-generated, queued and generating states per §7.8", () => {
    expect(render({ state: "idle", src: null })).toContain(t.notGenerated);
    expect(render({ state: "queued", src: null })).toContain(t.state_queued);
    expect(render({ state: "generating", src: null })).toContain(t.state_generating);
  });

  it("marks the generating state with the running status colour, not a raw palette class", () => {
    const html = render({ state: "generating", src: null });
    expect(html).toContain("status-running");
    expect(html).not.toMatch(/(?:bg|text|border)-(?:orange|amber|red|emerald|blue)-\d{2,3}/);
  });

  it("adds the stale badge on top of a normally rendered media frame", () => {
    const html = render({ state: "stale", frame: "card" });
    // §7.8 里过期是叠加角标——媒体照常显示。
    expect(html).toContain("<img");
    expect(html).toContain(t.state_expired);
    expect(html).toContain('data-overlay="top-left"');
  });

  it("falls back to the neutral not-generated label for an unknown state", () => {
    expect(render({ state: "something_new", src: null })).toContain(t.notGenerated);
  });
});

describe("§7.6 overlay density (D-015)", () => {
  it("F0 (micro) carries no overlay at all", () => {
    const html = render({ frame: "micro" });
    expect(html).not.toContain("data-overlay=");
  });

  it("F1 (compact) shows only the top-right status and the bottom-left duration", () => {
    // F1 的时长胶囊画在「无控制条」的画面上（有点击放大的视频走这条路；无 onClick 的视频
    // 由控制条接管下沿，见下面「control bar replaces」用例）。
    const html = render({ frame: "compact", kind: "video", duration: 8, onClick: () => {} });
    const positions = [...html.matchAll(/data-overlay="([a-z-]+)"/g)].map((m) => m[1]);
    expect(positions.sort()).toEqual(["bottom-left", "top-right"]);
    // F1 去掉放大按钮与媒体类型角标（§7.6）。
    expect(html).not.toContain('data-overlay="bottom-right"');
    expect(html).not.toContain('data-overlay="top-left"');
    // §3.4 / D-010：时长角标的格式是 `m:ss`。
    expect(html).toContain("0:08");
  });

  it("renders no duration pill when the media has no known duration", () => {
    expect(render({ frame: "card", kind: "image" })).not.toContain('data-overlay="bottom-left"');
  });

  it("the control bar replaces the bottom-left duration pill on every tier (no overlap)", () => {
    // 2026-10-06：控制条贴下沿整条渲染，左下时长胶囊再画上去会正好压住播放/静音键——
    // 有控制条时胶囊让位，时长并进控制条尾端（`当前时间/总时长`，§7.7），信息不丢。
    for (const frame of ["compact", "card", "stage"] as const) {
      const html = render({ frame, kind: "video", duration: 8 });
      expect(html).toContain('data-control-bar="video"');
      expect(html).not.toContain('data-overlay="bottom-left"');
      expect(html).toContain("0:00 / 0:08");
    }
  });

  it("F2/F3 add the top-left type pill and the bottom-right zoom button", () => {
    for (const frame of ["card", "stage"] as const) {
      const html = render({ frame });
      const positions = [...html.matchAll(/data-overlay="([a-z-]+)"/g)].map((m) => m[1]);
      expect(positions).toContain("top-left");
      expect(positions).toContain("top-right");
    }
  });

  it("keeps every overlay on the theme-independent media scrim tokens (D-007)", () => {
    const html = render({ frame: "card", kind: "video" });
    // §2.5 的固定色媒体 token，不能用会随主题变的调色板类。
    expect(html).toContain("var(--mal-media-scrim)");
    expect(html).toContain("var(--mal-media-overlay-fg)");
    expect(html).toContain("var(--mal-media-control-bg)");
    expect(html).not.toMatch(/(?:bg|text|border)-(?:zinc|slate|gray|neutral)-\d{2,3}/);
    expect(html).not.toMatch(/(?:bg|text|border)-(?:black|white)\b/);
  });

  it("does not overlay a bare placeholder frame", () => {
    // §7.6 的叠加层只装饰真实媒体；未生成的格子只显示 §7.8 的居中图标与文字。
    const html = render({ frame: "card", state: "idle", src: null });
    expect(html).not.toContain("data-overlay=");
  });
});
