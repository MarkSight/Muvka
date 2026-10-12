import { copyFileSync, existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MarkArtLandDb, mediaAssetVersions, soundLibraryEntries } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  measure: vi.fn(),
  runFfmpeg: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));
vi.mock("@/lib/server/soundLibrary/soundMeasure", () => ({ measureSoundFile: mocks.measure }));
vi.mock("@/lib/server/ffmpeg", () => ({ runFfmpeg: mocks.runFfmpeg }));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import type { SoundMeasurement } from "@/lib/server/soundLibrary/soundMeasure";
import { POST } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-sound-upload-"));
const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const WAV = Uint8Array.from([...Buffer.from("RIFF"), 1, 0, 0, 0, ...Buffer.from("WAVEfmt ")]);

const SFX_OK: SoundMeasurement = {
  durationMs: 800,
  sampleRateHz: 48_000,
  channels: 1,
  codec: "pcm_s16le",
  integratedLufs: null,
  loudnessRangeLu: null,
  truePeakDb: -5.5,
  samplePeakDb: -6,
  rmsDb: -20,
  crestFactorDb: 14,
  dcOffset: 0,
  clippedSamples: 0,
  leadingSilenceMs: 10,
  trailingSilenceMs: 0,
  spectralCentroidHz: 1000,
  spectralSpreadHz: 500,
  spectralFlatness: 0.5,
  loop: null,
};

function form(overrides: Record<string, string | File | null> = {}) {
  const values: Record<string, string | File | null> = {
    layer: "sfx",
    category: "sfx.door",
    title: "关门声",
    licenseKind: "own",
    declared: "true",
    file: new File([WAV], "door.wav", { type: "audio/wav" }),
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
const entries = () => db.select().from(soundLibraryEntries).all();

describe("POST sound-library/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.measure.mockResolvedValue(SFX_OK);
    mocks.runFfmpeg.mockImplementation(async (args: string[]) => {
      copyFileSync(args[args.indexOf("-i") + 1] as string, args.at(-1) as string);
    });
  });

  it("别人的项目 404，什么都不落", async () => {
    expect((await post("prj_2", form())).status).toBe(404);
    expect(entries()).toEqual([]);
    expect(mocks.measure).not.toHaveBeenCalled();
  });

  it("必须勾选授权声明；授权类型只收四种，NC / ND 一律拒收", async () => {
    const noDeclaration = await post("prj_1", form({ declared: null }));
    expect(noDeclaration.status).toBe(400);
    expect((await noDeclaration.json()).error).toBe("sound_declaration_required");
    for (const licenseKind of ["cc_by_nc", "cc_by_nd", "unknown", ""]) {
      const response = await post("prj_1", form({ licenseKind }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("sound_license_invalid");
    }
    expect(entries()).toEqual([]);
  });

  it("cc_by 必须署名", async () => {
    const response = await post("prj_1", form({ licenseKind: "cc_by" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("sound_attribution_required");
    expect(mocks.measure).not.toHaveBeenCalled();
  });

  it("层与类别必须对得上，标题必填", async () => {
    for (const overrides of [
      { layer: "sfx", category: "amb.wind" },
      { layer: "ambient", category: "sfx.door" },
      { layer: "music", category: "sfx.door" },
      { layer: "voice", category: "sfx.door" },
      { layer: "sfx", category: "nonsense" },
    ]) {
      const response = await post("prj_1", form(overrides));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_category");
    }
    const noTitle = await post("prj_1", form({ title: " " }));
    expect(noTitle.status).toBe(400);
    expect((await noTitle.json()).error).toBe("invalid_input");
  });

  it("按字节头核验类型；超过 30 MiB 返回 413", async () => {
    const fake = new File([Buffer.from("plain text")], "x.wav", { type: "audio/wav" });
    const response = await post("prj_1", form({ file: fake }));
    expect(response.status).toBe(415);
    expect((await response.json()).error).toBe("invalid_media_type");
    const big = new File([new Uint8Array(30 * 1024 * 1024 + 1)], "big.wav", { type: "audio/wav" });
    expect((await post("prj_1", form({ file: big }))).status).toBe(413);
    expect(entries()).toEqual([]);
  });

  it("入库校验不合格：422 带具体原因码，不入库，临时文件被清掉", async () => {
    mocks.measure.mockResolvedValue({ ...SFX_OK, samplePeakDb: -20, leadingSilenceMs: 200 });
    const response = await post("prj_1", form());
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toBe("sound_qa_failed");
    expect(body.codes).toEqual(
      expect.arrayContaining(["loudness_out_of_range", "leading_silence"]),
    );
    expect(entries()).toEqual([]);
    expect(db.select().from(mediaAssetVersions).all()).toEqual([]);
    const libraryDir = join(dataRoot, "storage", "library");
    expect(existsSync(libraryDir) ? readdirSync(libraryDir) : []).toEqual([]);
  });

  it("环境床必须可循环", async () => {
    mocks.measure.mockResolvedValue({
      ...SFX_OK,
      durationMs: 30_000,
      channels: 2,
      integratedLufs: -28,
      samplePeakDb: -10,
      truePeakDb: -9,
      leadingSilenceMs: 0,
      loop: null,
    });
    const response = await post(
      "prj_1",
      form({ layer: "ambient", category: "amb.wind", loopable: "false" }),
    );
    expect(response.status).toBe(422);
    expect((await response.json()).codes).toContain("not_loopable");
  });

  it("测量工具不可用：503 sound_qa_unavailable，不入库", async () => {
    mocks.measure.mockRejectedValue(new Error("ffmpeg_not_found"));
    const response = await post("prj_1", form());
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("sound_qa_unavailable");
    expect(entries()).toEqual([]);
  });

  it("成功：入库为本项目 active 条目，自有授权 = user_recorded，字节在 library 分类", async () => {
    const response = await post("prj_1", form());
    expect(response.status).toBe(201);
    const { entry, mediaPath } = await response.json();
    expect(entry).toMatchObject({
      projectId: "prj_1",
      layer: "sfx",
      category: "sfx.door",
      title: "关门声",
      source: "user_recorded",
      qaState: "passed",
      state: "active",
      listeningReview: "unreviewed",
      license: { kind: "own", declaredByUserId: "usr_1" },
    });
    expect(mediaPath).toMatch(/^storage\/library\/.+\.wav$/);
    expect(entries()).toHaveLength(1);
  });

  it("cc_by 带署名：source = licensed_upload，署名与来源说明入 license", async () => {
    const response = await post(
      "prj_1",
      form({ licenseKind: "cc_by", attribution: "Foley by A", sourceNote: "freesound.org/x" }),
    );
    expect(response.status).toBe(201);
    expect((await response.json()).entry).toMatchObject({
      source: "licensed_upload",
      license: { kind: "cc_by", attribution: "Foley by A", sourceNote: "freesound.org/x" },
    });
  });
});
