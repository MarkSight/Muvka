import { requestJson } from "@/lib/api";
import {
  COMFYUI_IMAGE_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
  resolveGenerationProfile,
} from "@markartland/providers";
import type { GenerationRecipe } from "@markartland/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  candidateDownloadFilename,
  commitMediaArchive,
  createCreationThread,
  fetchCreationTimelineRequests,
  isUploadedVersion,
  listCreationAssets,
  mediaVersionUrl,
  polishPromptText,
  previewMediaArchive,
  submitGeneration,
  triggerMediaVersionDownload,
  uploadCreationAssets,
  validateGenerationDraft,
} from "./creationHomeClient";

// ── mock requestJson：调用由用例控制，不碰网络 ──────────────────────────────────────────
// 上面的 import 仍指向真实模块；vi.mock 会把替换提升到顶层，好让包装函数跑出
// 自己的结果解包逻辑。
vi.mock("@/lib/api", () => ({
  requestJson: vi.fn(),
}));

const mockRequestJson = vi.mocked(requestJson);

afterEach(() => {
  vi.clearAllMocks();
});

// ── validateGenerationDraft 用例 ─────────────────────────────────────────────

describe("validateGenerationDraft", () => {
  it("returns data on success", async () => {
    const data = {
      valid: true as const,
      normalizedRecipe: { modality: "video" } as never,
      capabilities: [],
      allCapabilities: [],
      automaticAdjustments: [],
    };
    mockRequestJson.mockResolvedValue({ ok: true, data });

    const result = await validateGenerationDraft({
      scope: { kind: "private" },
      recipe: { modality: "video" } as never,
    });

    expect(result).toBe(data);
    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/validate", {
      method: "POST",
      json: expect.objectContaining({ scope: expect.anything(), recipe: expect.anything() }),
    });
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: null },
    });

    await expect(
      validateGenerationDraft({
        scope: { kind: "private" },
        recipe: { modality: "video" } as never,
      }),
    ).rejects.toThrow("validate_failed_422");
  });
});

// ── submitGeneration 用例 ────────────────────────────────────────────────────

describe("submitGeneration", () => {
  const input = {
    threadId: "thr_1",
    recipe: { modality: "video" } as never,
    requestId: "req_1",
  };

  const imageRecipe: GenerationRecipe = {
    modality: "image",
    mode: "text",
    prompt: { text: "月光下的城堡" },
    inputs: [],
    output: { image: { count: 1, aspect: "16:9", resolution: "1.5K", format: "png" } },
    controls: { promptEnhancement: false },
    selection: {
      policy: "pinned",
      providerId: COMFYUI_IMAGE_GENERATION_PROFILE.providerId,
      modelName: COMFYUI_IMAGE_GENERATION_PROFILE.modelName,
    },
  };

  // 真实resolver形状对应服务端422；复盘：docs/fixlog/2026-10-06-generation-conflict-crash.md。
  it("regression: 图片生成拒绝对象不能使首页冲突列表不可迭代（2026-10-06）", async () => {
    const recipe: GenerationRecipe = {
      ...imageRecipe,
      output: { image: { ...imageRecipe.output.image, resolution: "unsupported" } },
    };
    const resolution = resolveGenerationProfile({
      recipe,
      profiles: [COMFYUI_IMAGE_GENERATION_PROFILE],
      availability: [],
    });
    expect(resolution.ok).toBe(false);
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: { error: "capability_conflict", conflicts: resolution } },
    });
    const outcome = await submitGeneration({ ...input, recipe });
    expect(outcome).toMatchObject({
      ok: false,
      failure: { kind: "capability_conflict", conflicts: [{ code: "resolution_unsupported" }] },
    });
    if (outcome.ok || outcome.failure.kind !== "capability_conflict")
      throw new Error("wrong branch");
    expect([...outcome.failure.conflicts]).toHaveLength(1);
  });

  it("regression: 图片连接不可用时提供提交失败而非空冲突（2026-10-06）", async () => {
    const resolution = resolveGenerationProfile({
      recipe: imageRecipe,
      profiles: [COMFYUI_IMAGE_GENERATION_PROFILE],
      availability: [],
    });
    expect(resolution).toMatchObject({ ok: false, conflicts: [] });
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: { error: "capability_conflict", conflicts: resolution } },
    });
    expect(await submitGeneration({ ...input, recipe: imageRecipe })).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 422 },
    });
  });

  it("regression: 自动图片模型连接不可用时不展示其他厂商规格冲突（2026-10-06）", async () => {
    const recipe: GenerationRecipe = { ...imageRecipe, selection: { policy: "auto" } };
    const resolution = resolveGenerationProfile({
      recipe,
      profiles: [COMFYUI_IMAGE_GENERATION_PROFILE, ...DOUBAO_SEEDREAM_GENERATION_PROFILES],
      availability: [],
    });
    expect(resolution).toMatchObject({ ok: false, conflicts: expect.any(Array) });
    if (resolution.ok) throw new Error("expected a connection failure");
    expect(resolution.conflicts.length).toBeGreaterThan(0);
    expect(resolution.trace).toContainEqual(
      expect.objectContaining({ stage: "capability", outcome: "accepted" }),
    );
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: { error: "capability_conflict", conflicts: resolution } },
    });
    expect(await submitGeneration({ ...input, recipe })).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 422 },
    });
  });

  it("regression: 只展示当前目标模型冲突并合并重复字段（2026-10-06）", async () => {
    const conflict = {
      code: "resolution_unsupported",
      path: ["output", "image", "resolution"],
      messageKey: "generation.capability.resolution_unsupported",
    };
    const unrelated = {
      code: "modality_unsupported",
      path: ["modality"],
      messageKey: "generation.capability.modality_unsupported",
    };
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: {
          error: "capability_conflict",
          conflicts: {
            ok: false,
            conflicts: [
              { profileRef: "other:video:v1", conflicts: [unrelated] },
              {
                profileRef: `${COMFYUI_IMAGE_GENERATION_PROFILE.providerId}:${COMFYUI_IMAGE_GENERATION_PROFILE.modelName}:v1`,
                conflicts: [conflict, conflict],
              },
            ],
          },
        },
      },
    });
    for (const selection of [imageRecipe.selection, { policy: "auto" as const }]) {
      expect(await submitGeneration({ ...input, recipe: { ...imageRecipe, selection } })).toEqual({
        ok: false,
        failure: { kind: "capability_conflict", conflicts: [conflict] },
      });
    }
  });

  it.each([undefined, null, "bad", {}, { conflicts: "bad" }, [{ code: "resolution_unsupported" }]])(
    "regression: 畸形生成冲突%s不进入页面渲染（2026-10-06）",
    async (conflicts) => {
      mockRequestJson.mockResolvedValue({
        ok: false,
        failure: { status: 422, body: { error: "capability_conflict", conflicts } },
      });
      expect(await submitGeneration({ ...input, recipe: imageRecipe })).toEqual({
        ok: false,
        failure: { kind: "request_failed", status: 422 },
      });
    },
  );

  it("returns ok with data on successful submission", async () => {
    const data = {
      requestId: "req_1",
      attemptId: "att_1",
      taskId: "tsk_1",
      threadId: "thr_1",
      reused: false,
      normalizedRecipe: { modality: "video" },
    };
    mockRequestJson.mockResolvedValue({ ok: true, data });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({ ok: true, data });
  });

  it("returns request_failed when 2xx body misses required fields", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { requestId: "req_1" }, // 缺少 attemptId
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 200 },
    });
  });

  it("returns request_failed on network failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 0, body: null },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 0 },
    });
  });

  it("returns capability_conflict on 422 capability_conflict", async () => {
    const conflict = {
      code: "resolution_unsupported",
      path: ["output", "video", "resolution"],
      messageKey: "generation.capability.resolution_unsupported",
    };
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: { error: "capability_conflict", conflicts: [conflict] },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "capability_conflict", conflicts: [conflict] },
    });
  });

  it("returns invalid_recipe on 422 invalid_recipe", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: { error: "invalid_recipe" } },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "invalid_recipe" },
    });
  });

  it("returns input_version on input_version_missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: { error: "input_version_missing", mediaVersionId: "mv_1" },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "input_version", mediaVersionId: "mv_1" },
    });
  });

  it("returns idempotency_conflict on 409 idempotency_conflict", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 409,
        body: { error: "idempotency_conflict" },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "idempotency_conflict" },
    });
  });

  // 20261005 回归：服务端 422 `workflow_missing`（D-004 冻结绑定拒绝）此前落进 default
  // 分支变成笼统的 request_failed，界面只剩「提交失败，草稿已保留」——现在按专名分类，
  // 让作曲器显示「重新登记工作流或改选模型」的专属提示。
  it("returns workflow_missing on 422 workflow_missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 422,
        body: { error: "workflow_missing", modelName: "comfyui-image:cwf_9f4be9f18d185bba" },
      },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "workflow_missing", modelName: "comfyui-image:cwf_9f4be9f18d185bba" },
    });
  });

  it("returns request_failed for unhandled error kinds", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 500, body: { error: "server_meltdown" } },
    });

    const outcome = await submitGeneration(input);
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: "request_failed", status: 500 },
    });
  });
});

// ── createCreationThread 用例 ────────────────────────────────────────────────

describe("createCreationThread", () => {
  it("returns { id } from thread response", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { thread: { id: "thr_42" } },
    });

    const result = await createCreationThread({ kind: "private" });
    expect(result).toEqual({ id: "thr_42" });
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 500, body: null },
    });

    await expect(createCreationThread({ kind: "private" })).rejects.toThrow(
      "create_thread_failed_500",
    );
  });
});

// ── listCreationAssets 用例 ──────────────────────────────────────────────────

describe("listCreationAssets", () => {
  it("returns data on success and builds correct URL", async () => {
    const page = { items: [], nextCursor: null };
    mockRequestJson.mockResolvedValue({ ok: true, data: page });

    const result = await listCreationAssets({
      tab: "session",
      threadId: "thr_1",
      limit: 20,
    });

    expect(result).toBe(page);
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("/api/creation/assets?"));
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("tab=session"));
    expect(mockRequestJson).toHaveBeenCalledWith(expect.stringContaining("threadId=thr_1"));
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(listCreationAssets({ tab: "session" })).rejects.toThrow("assets_failed_404");
  });
});

// ── fetchCreationTimelineRequests 用例 ───────────────────────────────────────

describe("fetchCreationTimelineRequests", () => {
  it("returns data on success", async () => {
    const page = {
      thread: {},
      requests: { items: [], nextCursor: null },
    };
    mockRequestJson.mockResolvedValue({ ok: true, data: page });

    const result = await fetchCreationTimelineRequests("thr_1");
    expect(result).toBe(page);
  });

  it("includes cursor and limit params", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { thread: {}, requests: { items: [], nextCursor: null } },
    });

    await fetchCreationTimelineRequests("thr_1", "cursor_abc", 10);

    const calledUrl = mockRequestJson.mock.calls[0]![0] as string;
    expect(calledUrl).toContain("cursor=cursor_abc");
    expect(calledUrl).toContain("limit=10");
    expect(calledUrl).toContain("requests=1");
  });

  it("throws on failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(fetchCreationTimelineRequests("thr_1")).rejects.toThrow("timeline_failed_404");
  });
});

// ── previewMediaArchive 用例 ─────────────────────────────────────────────────

describe("previewMediaArchive", () => {
  const preview = {
    mediaVersionId: "mv_1",
    targetProjectId: "pj_1",
    targetScopeId: "sc_1",
    newMembership: true,
    noByteCopy: false,
    lineageVersionIds: ["mv_0"],
  };

  it("returns the preview on success", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { preview },
    });

    const result = await previewMediaArchive("mv_1", "pj_1");
    expect(result).toEqual(preview);
  });

  it("throws when preview field is missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: {},
    });

    await expect(previewMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_preview_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(previewMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_preview_failed_404");
  });
});

// ── commitMediaArchive 用例 ──────────────────────────────────────────────────

describe("commitMediaArchive", () => {
  const commit = {
    mediaVersionId: "mv_1",
    targetScopeId: "sc_1",
    membershipId: "mem_1",
    reused: false,
    lineageCommitted: 1,
  };

  it("returns the commit on success", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: { commit },
    });

    const result = await commitMediaArchive("mv_1", "pj_1");
    expect(result).toEqual(commit);
  });

  it("throws when commit field is missing", async () => {
    mockRequestJson.mockResolvedValue({
      ok: true,
      data: {},
    });

    await expect(commitMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_commit_failed_200");
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 409, body: null },
    });

    await expect(commitMediaArchive("mv_1", "pj_1")).rejects.toThrow("archive_commit_failed_409");
  });
});

// ── uploadCreationAssets（F-015 带 scope 的上传） ────────────────────────────────

describe("uploadCreationAssets", () => {
  function file(name: string, type = "image/png"): File {
    return new File([new Uint8Array([1, 2, 3])], name, { type });
  }

  it("posts multipart to the scope-aware upload route with the private scope", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions: [] } });

    await uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] });

    expect(mockRequestJson).toHaveBeenCalledTimes(1);
    const [url, init] = mockRequestJson.mock.calls[0] ?? [];
    expect(url).toBe("/api/creation/assets/upload");
    expect(init?.method).toBe("POST");
    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("scopeKind")).toBe("private");
    expect(form.get("projectId")).toBeNull();
    expect(form.getAll("files")).toHaveLength(1);
  });

  it("sends the project id for a project scope and every picked file", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions: [] } });

    const files = [file("a.png"), file("b.mp4", "video/mp4")];
    await uploadCreationAssets({ scope: { kind: "project", projectId: "pj_9" }, files });

    const form = mockRequestJson.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get("scopeKind")).toBe("project");
    expect(form.get("projectId")).toBe("pj_9");
    expect(form.getAll("files")).toHaveLength(2);
  });

  it("never calls the route for an empty selection", async () => {
    const result = await uploadCreationAssets({ scope: { kind: "private" }, files: null });
    expect(result).toEqual([]);
    expect(mockRequestJson).not.toHaveBeenCalled();
  });

  it("returns the per-file results and surfaces HTTP failure", async () => {
    const versions = [
      { id: "mv_1", name: "a.png", size: 3, type: "image/png", mediaKind: "image", reused: false },
      { error: "file_too_large", name: "b.mp4" },
    ];
    mockRequestJson.mockResolvedValue({ ok: true, data: { versions } });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).resolves.toEqual(versions);

    mockRequestJson.mockResolvedValue({ ok: false, failure: { status: 413, body: null } });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).rejects.toThrow("upload_failed_413");
  });

  // 整批失败时响应体里的稳定错误码要原样透出（不再坍缩成 upload_failed_<status>）。
  it("throws the stable body error code for whole-request failures", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 400, body: { error: "too_many_files" } },
    });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).rejects.toThrow("too_many_files");

    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 400, body: { error: "invalid_scope" } },
    });
    await expect(
      uploadCreationAssets({ scope: { kind: "private" }, files: [file("a.png")] }),
    ).rejects.toThrow("invalid_scope");
  });

  it("tells stored versions apart from per-file rejections", () => {
    expect(
      isUploadedVersion({
        id: "mv_1",
        name: "a.png",
        size: 3,
        type: "image/png",
        mediaKind: "image",
        reused: false,
      }),
    ).toBe(true);
    expect(isUploadedVersion({ error: "unsupported_mime", name: "b.bin" })).toBe(false);
  });
});

// ── 带鉴权的媒体 URL 与下载命令（F-016/F-017 共享下载 owner）───────────────────────────────

describe("mediaVersionUrl", () => {
  it("encodes the id into the authorized media entry", () => {
    expect(mediaVersionUrl("mv 1/2")).toBe("/api/media-versions/mv%201%2F2");
  });
});

describe("candidateDownloadFilename", () => {
  it("names the file by kind, ordinal and version, defaulting to media", () => {
    expect(
      candidateDownloadFilename({ mediaKind: "video", ordinal: 2, mediaVersionId: "mv_9" }),
    ).toBe("video-3-mv_9");
    expect(candidateDownloadFilename({ mediaKind: null, ordinal: 0, mediaVersionId: "mv_1" })).toBe(
      "media-1-mv_1",
    );
  });
});

describe("triggerMediaVersionDownload", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("clicks a same-origin anchor and removes it again (no leftover node)", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    triggerMediaVersionDownload("mv_1", "video-1-mv_1");

    expect(click).toHaveBeenCalledTimes(1);
    expect(document.querySelector("a")).toBeNull();
    click.mockRestore();
  });

  it("points the anchor at the authorized entry with the requested filename", () => {
    const seen: Array<{ href: string; download: string }> = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function capture(this: HTMLAnchorElement) {
        seen.push({ href: this.getAttribute("href") ?? "", download: this.download });
      });

    triggerMediaVersionDownload("mv_1");

    expect(seen).toEqual([{ href: "/api/media-versions/mv_1", download: "mv_1" }]);
    click.mockRestore();
  });
});

// ── polishPromptText（2026-09-25 加的网络失败重试） ──────────────────────────────────
// 只重试瞬时网络失败（`status: 0`，代表请求根本没到服务端）：当时在网络面板里看到真实的
// net::ERR_CONNECTION_REFUSED，紧接着一次相同请求就成功了。重试间隔取自
// POLISH_NETWORK_RETRY_DELAYS_MS，用例用假定时器驱动。

describe("polishPromptText", () => {
  const input = {
    text: "a girl in the rain",
    familyId: "minimax-h3",
    modality: "video" as const,
    mode: "text" as const,
    references: { image: 0, video: 0, audio: 0 },
  };

  it("returns the polished text on a plain success — no retry", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: { text: "polished" } });

    const result = await polishPromptText(input);

    expect(result).toEqual({ ok: true, text: "polished" });
    expect(mockRequestJson).toHaveBeenCalledTimes(1);
  });

  it("maps 409 to text_model_unavailable without retrying — a real server answer, not a dropped request", async () => {
    mockRequestJson.mockResolvedValue({ ok: false, failure: { status: 409, body: null } });

    const result = await polishPromptText(input);

    expect(result).toEqual({ ok: false, reason: "text_model_unavailable" });
    expect(mockRequestJson).toHaveBeenCalledTimes(1);
  });

  it("maps a real server error (502) to 'failed' without retrying", async () => {
    mockRequestJson.mockResolvedValue({ ok: false, failure: { status: 502, body: null } });

    const result = await polishPromptText(input);

    expect(result).toEqual({ ok: false, reason: "failed" });
    expect(mockRequestJson).toHaveBeenCalledTimes(1);
  });

  it("retries a network failure (status 0) and succeeds once the server answers", async () => {
    vi.useFakeTimers();
    try {
      mockRequestJson
        .mockResolvedValueOnce({ ok: false, failure: { status: 0, body: null } })
        .mockResolvedValueOnce({ ok: true, data: { text: "polished after retry" } });

      const pending = polishPromptText(input);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ ok: true, text: "polished after retry" });
      expect(mockRequestJson).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up as 'failed' once every retry also hits status 0", async () => {
    vi.useFakeTimers();
    try {
      mockRequestJson.mockResolvedValue({ ok: false, failure: { status: 0, body: null } });

      const pending = polishPromptText(input);
      await vi.runAllTimersAsync();
      const result = await pending;

      // 首次尝试 + `POLISH_NETWORK_RETRY_DELAYS_MS` 里每个延迟各重试一次，共 3 次。
      expect(result).toEqual({ ok: false, reason: "failed" });
      expect(mockRequestJson).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
