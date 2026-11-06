/** 受理证据的优先级回归；见 docs/fixlog/2026-10-16-漫剧全流程故障修复.md。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDb, projects, runMigrations, tasks, users } from "@muvka/db";
import {
  AsyncJobGenerationFailedError,
  AsyncJobRejectedError,
  AsyncJobSubmissionUnknownError,
} from "@muvka/providers";
import { afterAll, describe, expect, it } from "vitest";
import { ComfySubmissionError } from "./comfySubmissionError";
import { imageTaskFailure, imageTaskResumePoint, imageTaskRetryBlock } from "./imageTaskRecovery";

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

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E02-resume-point";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function makeTaskDb(imageDispatch?: Record<string, unknown>) {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(tasks)
    .values({
      id: "tsk_1",
      projectId: "prj_1",
      type: "image_refinement",
      payload: imageDispatch ? { outputDiagnostics: { imageDispatch } } : {},
      createdAt: 1,
    })
    .run();
  return db;
}

function writeResult(ref: string): void {
  const full = join(dataDir, ...ref.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, "png-bytes");
}

describe("D-707 imageTaskResumePoint 四分支", () => {
  const input = { projectId: "prj_1", taskId: "tsk_1" };

  it("没有受理诊断（或明确未受理）时是 fresh", () => {
    expect(imageTaskResumePoint(makeTaskDb(), input)).toEqual({ kind: "fresh" });
    expect(imageTaskResumePoint(makeTaskDb({ phase: "not_accepted" }), input)).toEqual({
      kind: "fresh",
    });
  });

  it("dispatching 或 accepted 受理不明：blocked，错误是不可重试的 image_result_pending", () => {
    for (const phase of ["dispatching", "accepted"]) {
      const point = imageTaskResumePoint(makeTaskDb({ phase, remoteJobId: "job-1" }), input);
      expect(point.kind).toBe("blocked");
      if (point.kind !== "blocked") continue;
      expect(point.error).toMatchObject({
        code: "image_result_pending",
        retry: { retry: false, nextAction: "inspect_failure" },
      });
      expect(point.error.message).toContain("remote job job-1");
    }
  });

  it("produced 且结果文件在：resume_local，只重做本地合成与登记", () => {
    const resultRef = "storage/images/refine-result.png";
    writeResult(resultRef);
    const db = makeTaskDb({ phase: "produced", resultRef });
    expect(imageTaskResumePoint(db, input)).toEqual({ kind: "resume_local", resultRef });
    const completed = makeTaskDb({ phase: "completed", resultRef });
    expect(imageTaskResumePoint(completed, input)).toEqual({ kind: "resume_local", resultRef });
  });

  it("produced 但结果文件缺失（或没有结果引用）：blocked", () => {
    const missing = imageTaskResumePoint(
      makeTaskDb({ phase: "produced", resultRef: "storage/images/gone.png" }),
      input,
    );
    expect(missing.kind).toBe("blocked");
    const noRef = imageTaskResumePoint(makeTaskDb({ phase: "produced" }), input);
    expect(noRef.kind).toBe("blocked");
  });

  it("按项目隔离：别的项目的同名任务不影响判定", () => {
    const db = makeTaskDb({ phase: "dispatching" });
    expect(imageTaskResumePoint(db, { projectId: "prj_other", taskId: "tsk_1" })).toEqual({
      kind: "fresh",
    });
  });

  it("imageTaskRetryBlock 对 produced 仍返回 image_result_pending（常规出图行为不变）", () => {
    const resultRef = "storage/images/regular-result.png";
    writeResult(resultRef);
    const block = imageTaskRetryBlock(makeTaskDb({ phase: "produced", resultRef }), {
      ...input,
      targetKind: "storyboard",
      targetId: "sb_1",
    });
    expect(block).toMatchObject({ code: "image_result_pending", retry: { retry: false } });
    expect(block?.message).toContain(`local result ${resultRef}`);
    expect(block?.message).toContain("image-task:tsk_1");
  });
});

describe("D-1117 图片失败的下一步只用 inspect_failure", () => {
  it("受理不明、已有结果与阻断判定都不再出现 recover_remote，仍不可重试", () => {
    const unknown = imageTaskFailure(new AsyncJobSubmissionUnknownError(1), { taskId: "t" });
    const produced = imageTaskFailure(new Error("download failed"), {
      taskId: "t",
      resultRef: "storage/images/one.png",
    });
    const blocked = imageTaskRetryBlock(makeTaskDb({ phase: "dispatching" }), {
      projectId: "prj_1",
      taskId: "tsk_1",
      targetKind: "storyboard",
      targetId: "sb_1",
    });
    for (const error of [unknown, produced, blocked]) {
      expect(error).toMatchObject({ retry: { retry: false, nextAction: "inspect_failure" } });
      expect(JSON.stringify((error as { retry?: unknown }).retry)).not.toContain("recover_remote");
    }
  });
});
