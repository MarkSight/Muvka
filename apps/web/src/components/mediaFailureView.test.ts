import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView";

/*
 * Branch table rows 1-5 of docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md,
 * driven through the pure decision function MediaPreview calls, plus source
 * tripwires (explicitly labelled as such) for the parts that only exist as JSX.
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
    // Both branches must render the notice; if either one fell back to the
    // media element a failed generation would show a frame again.
    expect(previewSource.match(/data-testid="media-failure-notice"/g)?.length).toBe(2);
    expect(previewSource).toContain('renderMode === "failure"');
    expect(previewSource).toContain("{failureLabel}");
  });
});
