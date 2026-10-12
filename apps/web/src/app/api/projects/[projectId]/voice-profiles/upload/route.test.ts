import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MarkArtLandDb, materializeForProvider } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  createOrReuseActive: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.holder.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { POST } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-voice-upload-"));
const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const WAV = Uint8Array.from([
  ...Buffer.from("RIFF"),
  0x24,
  0,
  0,
  0,
  ...Buffer.from("WAVEfmt "),
  0,
  0,
  0,
  0,
]);

function form(overrides: Record<string, string | File | null> = {}) {
  const values: Record<string, string | File | null> = {
    assetId: "ast_lin",
    model: "p:base",
    transcript: "你好，这是逐字转写。",
    consentKind: "own_voice",
    file: new File([WAV], "sample.wav", { type: "audio/wav" }),
    ...overrides,
  };
  const body = new FormData();
  for (const [key, value] of Object.entries(values)) {
    if (value !== null) body.set(key, value);
  }
  return body;
}
const post = (projectId: string, body: FormData) =>
  POST(new Request("http://x", { method: "POST", body }), ctx(projectId));
let db: MarkArtLandDb;

describe("POST voice-profiles/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.createOrReuseActive.mockReturnValue({ reused: false, task: { id: "tsk_c" } });
  });

  it("别人的项目 404；别的项目的角色 404；非角色 400", async () => {
    expect((await post("prj_2", form())).status).toBe(404);
    expect((await post("prj_1", form({ assetId: "ast_foreign" }))).status).toBe(404);
    expect((await post("prj_1", form({ assetId: "ast_scene" }))).status).toBe(400);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("授权声明与逐字转写必填，否则 400 且不入队", async () => {
    const noConsent = await post("prj_1", form({ consentKind: null }));
    expect(noConsent.status).toBe(400);
    expect((await noConsent.json()).error).toBe("voice_consent_required");
    const badConsent = await post("prj_1", form({ consentKind: "synthetic" }));
    expect((await badConsent.json()).error).toBe("voice_consent_required");
    const noSpeaker = await post("prj_1", form({ consentKind: "authorized_speaker" }));
    expect((await noSpeaker.json()).error).toBe("voice_consent_required");
    const noTranscript = await post("prj_1", form({ transcript: "  " }));
    expect(noTranscript.status).toBe(400);
    expect((await noTranscript.json()).error).toBe("voice_transcript_required");
    const noFile = await post("prj_1", form({ file: null }));
    expect((await noFile.json()).error).toBe("file_required");
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("按字节头核验类型，不信任声明的 MIME 与扩展名", async () => {
    const fake = new File([Buffer.from("not audio at all")], "x.wav", { type: "audio/wav" });
    const response = await post("prj_1", form({ file: fake }));
    expect(response.status).toBe(415);
    expect((await response.json()).error).toBe("invalid_media_type");
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("超过 20 MiB 返回 413", async () => {
    const big = new File([new Uint8Array(20 * 1024 * 1024 + 1)], "big.wav", { type: "audio/wav" });
    const response = await post("prj_1", form({ file: big }));
    expect(response.status).toBe(413);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("成功：样本落盘，入队 voice_clone_prepare 并带授权声明与声明人", async () => {
    const response = await post(
      "prj_1",
      form({ consentKind: "authorized_speaker", speakerName: "张三", note: "书面授权" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ taskIds: ["tsk_c"] });
    const input = mocks.createOrReuseActive.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      projectId: "prj_1",
      type: "voice_clone_prepare",
      model: "p:base",
      relatedObject: { kind: "asset", id: "ast_lin" },
    });
    expect(input.payload).toMatchObject({
      transcript: "你好，这是逐字转写。",
      consent: { kind: "authorized_speaker", speakerName: "张三", note: "书面授权" },
      declaredByUserId: "usr_1",
    });
    const saved = materializeForProvider(input.payload.sampleDataRef);
    expect(existsSync(saved)).toBe(true);
    expect(readFileSync(saved).subarray(0, 4).toString()).toBe("RIFF");
  });
});
