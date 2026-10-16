/** 受理证据的优先级回归；见 docs/fixlog/2026-10-16-漫剧全流程故障修复.md。 */
import {
  AsyncJobGenerationFailedError,
  AsyncJobRejectedError,
  AsyncJobSubmissionUnknownError,
} from "@markartland/providers";
import { describe, expect, it } from "vitest";
import { ComfySubmissionError } from "./comfySubmissionError";
import { imageTaskFailure } from "./imageTaskRecovery";

describe("regression: 图片受理证据优先于下游错误（2026-10-16）", () => {
  it.each([
    new ComfySubmissionError("not_accepted", "connect", new Error("late downstream error")),
    new AsyncJobRejectedError("late downstream rejection", 429),
  ])("已有本地结果时不能被下游错误允许重新提交", (error) => {
    expect(
      imageTaskFailure(error, { taskId: "t", resultRef: "storage/images/one.png" }),
    ).toMatchObject({
      code: "image_result_pending",
      retry: { retry: false },
      message: expect.stringContaining("image-task:t"),
    });
  });
  it("明确未送达时仍允许原安全重试，不生成受理标记", () => {
    const failure = imageTaskFailure(
      new ComfySubmissionError("not_accepted", "upload", new Error("offline")),
      { taskId: "t" },
    );
    expect(failure).toMatchObject({ retry: { retry: true } });
    expect(failure.message).not.toContain("image-task:");
  });
  it("提交未知停止重提并保留同任务标记", () => {
    const failure = imageTaskFailure(new AsyncJobSubmissionUnknownError(1), { taskId: "t" });
    expect(failure).toMatchObject({ code: "submission_unknown", retry: { retry: false } });
    expect(failure.message).toContain("image-task:t");
  });
  it("ComfyUI 受理不明使用已登记的稳定错误码", () => {
    const failure = imageTaskFailure(
      new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error("offline")),
      { taskId: "t" },
    );
    expect(failure).toMatchObject({
      code: "comfy_submission_unconfirmed",
      retry: { retry: false },
    });
  });
  it("损坏的远端回执不能覆盖安全重试分类或泄露签名", () => {
    const failure = imageTaskFailure(new Error("download failed"), {
      taskId: "t",
      remoteJobId: "https://user:secret@[",
    });
    expect(failure).toMatchObject({ code: "image_result_pending", retry: { retry: false } });
    expect(failure.message).not.toContain("secret");
  });
  it("明确远端生成失败保留原类别，不伪装结果待取回", () => {
    const error = new AsyncJobGenerationFailedError("j", "generation failed");
    expect(imageTaskFailure(error, { taskId: "t", remoteJobId: "j" })).toBe(error);
  });
});
