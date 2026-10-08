import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationTimeline, type CreationTimelineProps } from "./CreationTimeline";
import type { TimelineOutputRow, TimelineRequestWithOutputs } from "./creationTimelineModel";

/* D-006/D-011/D-025：请求卡、partial 分组、候选卡占位、无自动播放。
 * 2026-10-03 起卡面收敛为「提示词 + 媒体」：状态表头、日期、血缘、候选徽标与动作
 * 全部随详情弹层下钻，弹层内容契约见 `creationCandidateDetail.test.tsx`。 */

function output(id: string, overrides: Partial<TimelineOutputRow> = {}): TimelineOutputRow {
  return {
    id,
    requestId: "req_1",
    ordinal: 0,
    state: "ready",
    mediaVersionId: "mv_1",
    ...overrides,
  };
}

function request(overrides: Partial<TimelineRequestWithOutputs> = {}): TimelineRequestWithOutputs {
  return {
    id: "req_1",
    state: "succeeded",
    createdAt: Date.UTC(2026, 0, 1),
    modality: "video",
    promptText: "a lighthouse in the storm",
    outputs: [output("out_1")],
    ...overrides,
  };
}

function timelineProps(overrides: Partial<CreationTimelineProps> = {}): CreationTimelineProps {
  return {
    requests: [],
    ...overrides,
  };
}

describe("CreationTimeline requests (D-006/D-025)", () => {
  // 用户裁决与复盘：docs/fixlog/2026-10-08-删除候选残留.md。
  it("regression: 删空候选后孤立提示词仍占结果区（2026-10-08）", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        requests={[request({ outputs: [output("removed", { state: "deleted" })] })]}
      />,
    );
    expect(html).toBe("");
  });

  it("还剩一个候选时保留提示词与该候选", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        requests={[
          request({
            outputs: [output("removed", { state: "deleted" }), output("kept", { ordinal: 1 })],
          }),
        ]}
      />,
    );
    expect(html).toContain("a lighthouse in the storm");
    expect(html).toContain('data-candidate-id="kept"');
    expect(html).not.toContain('data-candidate-id="removed"');
  });

  it.each(["accepted", "queued", "running"])("%s 尚未收到候选时保留进行中的请求", (state) => {
    const html = renderToStaticMarkup(
      <CreationTimeline requests={[request({ state, outputs: [] })]} />,
    );
    expect(html).toContain('data-request-id="req_1"');
  });

  it("本页删空但还有旧页时只保留加载入口", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline requests={[request({ outputs: [] })]} hasMore />,
    );
    expect(html).not.toContain('data-request-id="req_1"');
    expect(html).not.toContain('data-timeline-empty="true"');
    expect(html).toContain("Load earlier requests");
  });

  it("renders only the frozen prompt on the request card surface (2026-10-03)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).toContain('data-creation-timeline="true"');
    expect(html).toContain("a lighthouse in the storm");
    expect(html).toContain('data-request-state="succeeded"');
    // 状态表头、模态/日期与徽标不再出现在卡面上——它们在候选的详情弹层里。
    expect(html).not.toContain("data-request-state-label=");
    expect(html).not.toContain('data-badge="partial"');
    expect(html).not.toContain("2026-01-01");
  });

  it("renders the empty state when no requests exist", () => {
    const html = renderToStaticMarkup(<CreationTimeline {...timelineProps()} />);
    expect(html).toContain('data-timeline-empty="true"');
    expect(html).toContain("No requests yet");
  });

  it("keeps an aria-live polite region for state changes (D-010)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-timeline-live="true"');
  });

  it("keeps the lineage line off the card surface (it moved into the detail dialog)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request({ parentRequestId: "req_0", operation: "extend" })],
        })}
      />,
    );
    expect(html).not.toContain("data-lineage");
    expect(html).not.toContain("Derived from request req_0");
  });

  it("offers load-more only when a cursor page remains", () => {
    const withMore = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()], hasMore: true })} />,
    );
    expect(withMore).toContain("Load earlier requests");
    const withoutMore = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(withoutMore).not.toContain("Load earlier requests");
  });
});

describe("CreationTimeline partial failure (D-006 局部失败)", () => {
  it("splits partial results into succeeded and failed groups", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              state: "partially_succeeded",
              outputs: [
                output("out_ok", { state: "ready" }),
                output("out_bad", {
                  state: "failed",
                  errorReason: "quota exceeded",
                  mediaVersionId: null,
                }),
              ],
            }),
          ],
        })}
      />,
    );
    // partial 徽标随详情弹层下钻；卡面上由分组标签承担「哪半失败了」。
    expect(html).not.toContain('data-badge="partial"');
    expect(html).toContain('data-output-group="succeeded"');
    expect(html).toContain('data-output-group="failed"');
    expect(html).toContain("Succeeded");
    expect(html).toContain("Failed");
    expect(html).toContain("quota exceeded");
  });

  it("renders a single ungrouped candidate list for clean requests", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).not.toContain('data-output-group="succeeded"');
    expect(html).toContain('data-candidate-id="out_1"');
  });
});

describe("CreationCandidateCard (D-011/D-025/D-013)", () => {
  it("shows a placeholder frame with the media-pending note for ready candidates without a stored version", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "ready", ordinal: 2, mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-frame="true"');
    expect(html).toContain('data-candidate-state="ready"');
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-media-pending-note="true"');
    expect(html).toContain("Media serving is wired by the project asset viewer owner.");
  });

  it("shows the error reason for failed candidates instead of a media frame note", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [
                output("out_1", {
                  state: "quarantined",
                  errorReason: "policy: real-person",
                  mediaVersionId: null,
                }),
              ],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-error="true"');
    expect(html).toContain("policy: real-person");
    expect(html).not.toContain('data-media-pending-note="true"');
    // 失败候选没有媒体可看，不提供详情下钻入口。
    expect(html).not.toContain("data-candidate-detail=");
  });

  it("keeps candidate state badges off the card surface (detail dialog only)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { lateResult: true, hasNativeAudio: true })],
            }),
          ],
        })}
      />,
    );
    expect(html).not.toContain('data-badge="late-result"');
    expect(html).not.toContain('data-badge="native-audio"');
    expect(html).not.toContain("Late result");
  });

  it("renders video candidates through the shared MediaPreview, paused and metadata-only (F-016)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request({ outputs: [output("out_1"), output("out_2", { ordinal: 1 })] })],
        })}
      />,
    );
    // ready 且有 mediaVersionId 时由共享预览挂 `<video>`，安全默认值由它决定，
    // 播放控件也归它（不用原生 controls，不自动播放）。
    expect(html).toContain("<video");
    expect(html).toContain('src="/api/media-versions/mv_1"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain("playsInline");
    expect(html).toContain("muted");
    expect(html).not.toContain("autoplay");
    expect(html).not.toContain("controls");
    // 唯一的播放入口是 MediaPreview 的可访问播放按钮。
    expect(html).toContain('aria-label="Play"');
    // 媒体帧带候选几何类 `creation-candidate-media`。
    expect(html).toContain("creation-candidate-media");
    // 媒体已渲染时不再显示占位提示。
    expect(html).not.toContain('data-media-pending-note="true"');
  });

  it("opens details from a corner chip for videos and keeps the play surface intact", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    // 视频的画面点击仍是播放/暂停，详情入口是画框右上角的角标按钮。
    expect(html).toContain('data-candidate-detail="open"');
    expect(html).toContain('aria-label="View details"');
    // 动作按钮不再渲染在卡面上。
    expect(html).not.toContain("data-candidate-action=");
  });

  it("renders an img element for ready image candidates, whole-frame clickable (D-011)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "image",
              outputs: [output("out_img", { mediaKind: "image", width: 1024, height: 768 })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<img");
    expect(html).toContain("loading=");
    expect(html).toContain("/api/media-versions/mv_1");
    // 2026-09-24：帧按版本朝向落进两个固定盒子（4:3 横 / 3:4 竖），不按精确像素比。
    // 1024x768 是横向，落进 4:3（这里恰好等于它自身的比例）；非 4:3/3:4 的情况由
    // `mediaVersionFormat.test.ts` 直接覆盖 `frameOrientationRatio`。
    expect(html).toContain(`aspect-ratio:${4 / 3}`);
    // 图片候选整幅可点：MediaPreview 的 overlay 预览按钮就是详情入口，无需角标。
    expect(html).toContain('aria-label="Preview: a lighthouse in the storm"');
    expect(html).not.toContain("data-candidate-detail=");
    expect(html).not.toContain("data-candidate-action=");
  });

  it("falls back to the portrait box when a candidate has no dimensions (F-016)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "image",
              outputs: [output("out_img", { mediaKind: "image", width: null, height: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<img");
    // 客户端量到真实朝向（`onNaturalSize`）之前，`frameOrientationRatio` 默认按 3:4 竖构图。
    expect(html).toContain(`aspect-ratio:${3 / 4}`);
  });

  it("renders an audio element with a detail chip for ready audio candidates (D-011)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "audio",
              outputs: [output("out_aud", { mediaKind: "audio", durationMs: 5000 })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<audio");
    expect(html).toContain("controls");
    expect(html).toContain('data-candidate-detail="open"');
  });

  it("shows a placeholder frame for ready candidates without a media version", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "ready", mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-candidate-frame="true"');
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("data-generation-wave-loader");
  });

  it("shows a placeholder frame with the generation wave loader for materializing candidates", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "materializing", mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-generation-wave-loader="true"');
    expect(html).toContain('preserveAspectRatio="none"');
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
  });
});
