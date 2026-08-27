import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D-010/D-006 (F03-002). This giant client page has no jsdom in this repo
 * (see productionCameraControl.test.ts) — verification here follows the same
 * established source-tripwire convention: assert the wiring exists and the
 * pre-existing camera controls were only appended to, never reordered (B3).
 */
describe("production page blocking-editor integration", () => {
  const text = readFileSync(
    fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
    "utf8",
  );

  it("embeds BlockingEditor wired to the storyboard PATCH endpoint", () => {
    expect(text).toContain("BlockingEditor");
    expect(text).toContain("storyboardId: track.storyboardId, blocking: next");
  });

  it("保存成功: reuses the existing invalidate-on-success path for blocking edits, same mutation as camera/motion edits", () => {
    const editStoryboardBlock = text.slice(
      text.indexOf("const editStoryboard = useMutation"),
      text.indexOf("const backfill = useMutation"),
    );
    expect(editStoryboardBlock).toContain("onSuccess: () => invalidate()");
  });

  it("保存失败回滚: an optimistic write is rolled back to the pre-mutation snapshot on error", () => {
    const editStoryboardBlock = text.slice(
      text.indexOf("const editStoryboard = useMutation"),
      text.indexOf("const backfill = useMutation"),
    );
    expect(editStoryboardBlock).toContain("const previous = queryClient.getQueryData");
    expect(editStoryboardBlock).toContain(
      "queryClient.setQueryData(trackQueryKey, context.previous)",
    );
  });

  it("冲突标记可见: renders blockingCameraConflict when mergeCameraDirectives reports a conflict", () => {
    expect(text).toContain("mergeCameraDirectives(");
    expect(text).toContain("t.blockingCameraConflict");
  });

  it("B3: does not reorder the pre-existing camera/motion controls — BlockingEditor is appended after them", () => {
    const cameraIndex = text.indexOf("<CameraPresetControl");
    const motionIndex = text.indexOf("<MotionRegionBrush");
    const blockingIndex = text.indexOf("<BlockingEditor");
    expect(cameraIndex).toBeGreaterThan(0);
    expect(motionIndex).toBeGreaterThan(cameraIndex);
    expect(blockingIndex).toBeGreaterThan(motionIndex);
  });
});
