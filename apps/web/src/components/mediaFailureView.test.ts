import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView";

/**
 * 失败媒体的呈现决策（设计 docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 分支表 1–5 行）。
 *
 * 决策本身是纯函数，直接调用即可覆盖；「失败模式不挂载任何媒体元素」「图片与音频两条分支
 * 都要渲染失败提示」只存在于 `MediaPreview.tsx` 的 JSX 里，SSR 需要外部媒体数据不好构造，
 * 所以读源码文本守：必须 import 两个决策函数、唯一的 `resolveMediaRenderMode` 判定位、
 * 失败提示 testid 恰好两处、`renderMode === "failure"` 直接分支。
 * 对被扫描文件的要求：`MediaPreview.tsx` 的注释不得改变这些调用形态。
 */

const previewSource = readFileSync(
  fileURLToPath(new URL("./MediaPreview.tsx", import.meta.url)),
  "utf8",
);

describe("media render mode", () => {
  it("row 1: a failed generation with no file shows the failure notice", () => {
    expect(resolveMediaRenderMode({ state: "failed", hasSrc: false, loadFailed: false })).toBe(
      "failure",
    );
  });

  it("row 2: a failed generation still holding a file shows no picture", () => {
    expect(resolveMediaRenderMode({ state: "failed", hasSrc: true, loadFailed: false })).toBe(
      "failure",
    );
  });

  it("row 3: pending states keep the existing placeholder", () => {
    for (const state of ["idle", "queued", "generating", undefined]) {
      expect(resolveMediaRenderMode({ state, hasSrc: false, loadFailed: false })).toBe(
        "placeholder",
      );
    }
  });

  it("row 4: a succeeded file still renders", () => {
    expect(resolveMediaRenderMode({ state: "succeeded", hasSrc: true, loadFailed: false })).toBe(
      "media",
    );
  });

  it("row 5: a transient load error is a placeholder, not a failure", () => {
    expect(resolveMediaRenderMode({ state: "succeeded", hasSrc: true, loadFailed: true })).toBe(
      "placeholder",
    );
    expect(shouldRetryMediaLoad({ state: "succeeded", hasSrc: true, loadFailed: true })).toBe(true);
  });

  it("never retries the load of a generation that is known to have failed", () => {
    expect(shouldRetryMediaLoad({ state: "failed", hasSrc: true, loadFailed: true })).toBe(false);
  });

  it("does not retry when there is nothing to load", () => {
    expect(shouldRetryMediaLoad({ state: "generating", hasSrc: false, loadFailed: true })).toBe(
      false,
    );
  });
});

describe("MediaPreview wiring (source tripwire)", () => {
  it("routes every rendering decision through the shared contract", () => {
    expect(previewSource).toContain(
      'import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView"',
    );
    expect(previewSource).toContain("const renderMode = resolveMediaRenderMode({");
    expect(previewSource).toContain('const ok = renderMode === "media" && mediaUrl;');
    expect(previewSource).toContain("if (!shouldRetryMediaLoad({");
  });

  it("mounts no media element in failure mode, for pictures and for audio", () => {
    // 两个分支都必须渲染失败提示；任何一支退回媒体元素，生成失败的结果就会重新露出画面。
    expect(previewSource.match(/data-testid="media-failure-notice"/g)?.length).toBe(2);
    expect(previewSource).toContain('renderMode === "failure"');
    expect(previewSource).toContain("{failureLabel}");
  });
});
