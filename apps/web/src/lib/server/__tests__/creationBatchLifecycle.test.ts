/**
 * 创作批次的输出槽与取消生命周期回归，来源 docs/fixlog/2026-09-21-eight-fixes.md
 * （「防重复测试」一节列出的本文件与用例名）。
 *
 * 守护的契约：
 * 1. 每个输出槽都要落地（ready 或 failed），终态 attempt 不得重新派发，重复结算不新增事件；
 * 2. 单槽渲染失败不拖累兄弟槽，批次状态为 partially_succeeded；
 * 3. 取消打断后续输出时保留已成功的兄弟槽；排队中的任务取消后不留 placeholder/materializing；
 * 4. 老 polling attempt 没有每槽提交边界时不得重投（结果未知按失败处理，而不是重复提交）。
 *
 * 外部依赖：内存 sqlite 跑真实迁移（路径指向 packages/db/drizzle）；ComfyUI 由 mock fetch 代替
 * （`fakeComfy` 造提交、history、view 三类响应）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  comfyApiFiles,
  createDb,
  generationAttempts,
  generationEvents,
  generationRequestOutputs,
  generationRequests,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// 夹具用完整注册表（与生产提交路由同一份）：configA 文生图退役后，这里模拟的
// 仍是它退役前冻结的旧请求。
import { CREATION_GENERATION_PROFILE_REGISTRY } from "../creationGenerationRegistry";
import { createCreationThread } from "../dataObjects/creationThreadCommands";
import { createGenerationRequest } from "../dataObjects/generationRequestCommands";
import {
  completeGenerationOutput,
  materializeMediaVersion,
  settleGenerationRequestOutputs,
} from "../dataObjects/mediaVersionCommands";
import { creationGenerationTaskInput } from "../taskSubmission";
import { applyTaskTerminalEffects } from "../taskTerminalEffects";
import { runCreationGeneration } from "../workers";

const migrations = fileURLToPath(new URL("../../../../../../packages/db/drizzle", import.meta.url));
function fixture(count: number, scopeKind: "private" | "project" = "private") {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users).values({ id: "owner", name: "Owner", passwordHash: "hash", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "project", userId: "owner", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "comfy",
      providerId: "comfyui",
      enabled: true,
      inputValues: { baseUrl: "http://workflow.test" },
      enabledModels: [],
    })
    .run();
  db.insert(comfyApiFiles)
    .values({
      id: COMFYUI_LOCAL_WORKFLOW_IDS.image,
      name: "image",
      kind: "image",
      json: JSON.stringify({
        "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      }),
      createdAt: 1,
    })
    .run();
  const thread = createCreationThread(db, {
    userId: "owner",
    selection:
      scopeKind === "private" ? { kind: "private" } : { kind: "project", projectId: "project" },
  });
  if (!thread.ok) throw new Error("thread setup failed");
  const request = createGenerationRequest(db, {
    userId: "owner",
    threadId: thread.value.id,
    clientRequestId: "batch",
    recipe: {
      modality: "image",
      mode: "text",
      prompt: { text: "Clouds" },
      inputs: [],
      // 目录分辨率下限已提至 1.5K（2026-09 能力目录扩容），768P 会被 capability_conflict 拒绝。
      output: { image: { count, aspect: "9:16", resolution: "1.5K", format: "png" } },
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
    },
    capabilityProfiles: CREATION_GENERATION_PROFILE_REGISTRY,
    availability: [{ providerId: "comfyui", state: "connected" }],
  });
  if (!request.ok) throw new Error(JSON.stringify(request));
  const center = new TaskCenter(db, {
    onTaskChange: ({ task }) => applyTaskTerminalEffects(db, task),
  });
  const task = center.create(
    creationGenerationTaskInput(
      {
        id: thread.value.scopeId,
        kind: scopeKind,
        projectId: scopeKind === "project" ? "project" : null,
      },
      request,
    ),
  );
  return {
    db,
    center,
    task,
    request,
    outputs: () =>
      db.select().from(generationRequestOutputs).orderBy(generationRequestOutputs.ordinal).all(),
    state: () =>
      db.select().from(generationRequests).where(eq(generationRequests.id, request.requestId)).get()
        ?.state,
  };
}

function fakeComfy(
  options: { fail?: number | number[]; onDownload?: (index: number) => void } = {},
) {
  let submitted = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/prompt")) return Response.json({ prompt_id: `job-${++submitted}` });
      const match = url.match(/\/history\/job-(\d+)/);
      if (match) {
        const index = Number(match[1]);
        return Response.json({
          [`job-${index}`]: (
            Array.isArray(options.fail)
              ? options.fail.includes(index)
              : index === options.fail
          )
            ? {
                status: {
                  status_str: "error",
                  messages: [["execution_error", { exception_message: "render failed" }]],
                },
              }
            : {
                status: { status_str: "success" },
                outputs: {
                  "2": {
                    images: [{ filename: `out-${index}.png`, subfolder: "", type: "output" }],
                  },
                },
              },
        });
      }
      if (url.includes("/view?")) {
        const index = Number(new URL(url).searchParams.get("filename")?.match(/\d+/)?.[0]);
        options.onDownload?.(index);
        return new Response(new Uint8Array([137, 80, 78, 71, index]), {
          headers: { "content-type": "image/png" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  return () => submitted;
}

describe("regression: creation batch and cancellation lifecycle (2026-09-21)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "creation-batch-"));
    vi.stubEnv("MARKARTLAND_DATA_DIR", dataDir);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 20261004 起新请求统一最多 4 个输出（超过即 capability_conflict），count=8 的夹具
  // 不再可建；多槽物化的回归意图由 [1, 2, 4] 继续覆盖。
  it.each([1, 2, 4])(
    "materializes every slot for count %i and does not redispatch terminal attempts",
    async (count) => {
      const f = fixture(count);
      const submitted = fakeComfy();
      try {
        await runCreationGeneration(f.db, f.task);
        expect(submitted()).toBe(count);
        expect(f.outputs().map((output) => output.state)).toEqual(Array(count).fill("ready"));
        expect(f.state()).toBe("succeeded");
        await expect(runCreationGeneration(f.db, f.task)).rejects.toThrow(/already succeeded/);
        expect(submitted()).toBe(count);
        const before = f.db.select().from(generationEvents).all().length;
        settleGenerationRequestOutputs(f.db, f.request.requestId);
        expect(f.db.select().from(generationEvents).all()).toHaveLength(before);
      } finally {
        f.db.$client.close();
      }
    },
  );

  it("continues siblings after a render failure and reports partial success", async () => {
    const f = fixture(4);
    const submitted = fakeComfy({ fail: 2 });
    try {
      await runCreationGeneration(f.db, f.task);
      expect(submitted()).toBe(4);
      expect(f.outputs().map((output) => output.state)).toEqual([
        "ready",
        "failed",
        "ready",
        "ready",
      ]);
      expect(f.state()).toBe("partially_succeeded");
    } finally {
      f.db.$client.close();
    }
  });

  it("keeps an incomplete batch running until every slot settles", () => {
    const f = fixture(4);
    try {
      f.db
        .update(generationRequestOutputs)
        .set({ state: "failed", errorReason: "render failed" })
        .where(eq(generationRequestOutputs.ordinal, 0))
        .run();
      settleGenerationRequestOutputs(f.db, f.request.requestId);
      expect(f.state()).toBe("accepted");
    } finally {
      f.db.$client.close();
    }
  });

  it("retains successful siblings when cancellation interrupts a later output", async () => {
    const f = fixture(4);
    const submitted = fakeComfy({
      onDownload: (index) => {
        if (index === 2) f.center.cancel(f.task.id);
      },
    });
    try {
      await expect(runCreationGeneration(f.db, f.task)).rejects.toThrow(/cancelled/);
      expect(submitted()).toBe(2);
      expect(f.state()).toBe("cancelled");
      expect(f.outputs()[0]?.state).toBe("ready");
      expect(
        f.outputs().some((output) => ["placeholder", "materializing"].includes(output.state)),
      ).toBe(false);
      expect(f.db.select().from(generationAttempts).get()?.state).toBe("cancelled");
    } finally {
      f.db.$client.close();
    }
  });

  it("settles every slot when all outputs fail", async () => {
    const f = fixture(4);
    const submitted = fakeComfy({ fail: [1, 2, 3, 4] });
    try {
      await expect(runCreationGeneration(f.db, f.task)).rejects.toThrow(
        /All generation outputs failed/,
      );
      expect(submitted()).toBe(4);
      expect(f.outputs().map((output) => output.state)).toEqual(Array(4).fill("failed"));
      expect(f.state()).toBe("failed");
    } finally {
      f.db.$client.close();
    }
  });

  it("resumes untouched slots without repeating a delivered or interrupted submission", async () => {
    const f = fixture(4);
    const submitted = fakeComfy();
    try {
      const version = materializeMediaVersion(f.db, {
        ownerUserId: "owner",
        dataRef: "images/previous.png",
        sha256: "previous",
        byteLength: 5,
        mediaKind: "image",
        mediaType: "image/png",
      });
      completeGenerationOutput(f.db, { ...f.request, ordinal: 0, mediaVersionId: version.id });
      f.db
        .update(generationRequestOutputs)
        .set({ state: "materializing" })
        .where(eq(generationRequestOutputs.ordinal, 1))
        .run();
      f.db.update(generationAttempts).set({ state: "polling" }).run();
      await runCreationGeneration(f.db, f.task);
      expect(submitted()).toBe(2);
      expect(f.outputs().map((output) => output.state)).toEqual([
        "ready",
        "failed",
        "ready",
        "ready",
      ]);
      expect(f.outputs()[0]?.mediaVersionId).toBe(version.id);
      expect(f.outputs()[1]?.errorReason).toMatch(/outcome is unknown/);
      expect(f.state()).toBe("partially_succeeded");
    } finally {
      f.db.$client.close();
    }
  });

  it("does not resubmit legacy polling attempts without any per-slot submission boundary", async () => {
    const f = fixture(4);
    const submitted = fakeComfy();
    try {
      f.db.update(generationAttempts).set({ state: "polling" }).run();
      await expect(runCreationGeneration(f.db, f.task)).rejects.toThrow(
        /submission outcome is unknown/,
      );
      expect(submitted()).toBe(0);
      expect(f.outputs().every((output) => output.state === "failed")).toBe(true);
      expect(f.state()).toBe("failed");
    } finally {
      f.db.$client.close();
    }
  });

  it.each(["private", "project"] as const)(
    "cancels a queued %s task and all its placeholders exactly once without starting a worker",
    (scopeKind) => {
      const f = fixture(4, scopeKind);
      try {
        f.center.cancel(f.task.id);
        expect(f.state()).toBe("cancelled");
        expect(f.db.select().from(generationAttempts).get()?.state).toBe("cancelled");
        expect(
          f.outputs().every((output) => !["placeholder", "materializing"].includes(output.state)),
        ).toBe(true);
        const before = f.db.select().from(generationEvents).all().length;
        f.center.cancel(f.task.id);
        expect(f.db.select().from(generationEvents).all()).toHaveLength(before);
      } finally {
        f.db.$client.close();
      }
    },
  );
});
