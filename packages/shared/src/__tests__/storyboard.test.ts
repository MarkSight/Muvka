import { describe, expect, it } from "vitest";
import { MotionRegionSchema, StoryboardBlockingSchema, VideoDescSchema } from "../storyboard.js";

describe("camera control contract", () => {
  it("defaults intensity and regions", () =>
    expect(VideoDescSchema.parse({}).cameraIntensity).toBe("medium"));
  it("accepts five motion regions and rejects six or invalid axes", () => {
    const region = {
      id: "r",
      anchor: { x: 0.5, y: 0.5 },
      horizontal: 0,
      vertical: 0,
      proximity: 0,
    };
    expect(
      VideoDescSchema.parse({
        motionRegions: Array.from({ length: 5 }, (_, i) => ({ ...region, id: `r${i}` })),
      }).motionRegions,
    ).toHaveLength(5);
    expect(() =>
      VideoDescSchema.parse({
        motionRegions: Array.from({ length: 6 }, (_, i) => ({ ...region, id: `r${i}` })),
      }),
    ).toThrow();
    expect(() => MotionRegionSchema.parse({ ...region, horizontal: 25 })).toThrow();
  });
});

describe("VideoDesc 机位与轴线字段", () => {
  it("旧行缺字段时解析出空串默认值", () => {
    const parsed = VideoDescSchema.parse({ visual: "旧行" });
    expect(parsed.cameraPosition).toBe("");
    expect(parsed.axisNote).toBe("");
  });
  it("保留写入的机位与轴线说明", () => {
    const parsed = VideoDescSchema.parse({
      cameraPosition: "过肩，机位在林晚右后方",
      axisNote: "林晚看向画右，周岚看向画左",
    });
    expect(parsed.cameraPosition).toBe("过肩，机位在林晚右后方");
    expect(parsed.axisNote).toBe("林晚看向画右，周岚看向画左");
  });
});

describe("StoryboardBlockingSchema (A-1)", () => {
  const camera = {
    x: 0,
    y: 0,
    heightM: 1.5,
    facingDeg: 0,
    shotSize: "medium" as const,
    endPose: null,
  };
  const validPopulated = {
    version: 1 as const,
    stage: { widthM: 10, depthM: 8 },
    actors: [{ id: "a1", assetId: null, label: "旁白者", x: 1, y: 1, facingDeg: 90 }],
    camera,
  };

  it("accepts {} as legal 'no blocking' value", () => {
    expect(StoryboardBlockingSchema.parse({})).toEqual({});
  });

  it("accepts a fully populated layout and applies defaults for actors/endPose/shotSize", () => {
    const parsed = StoryboardBlockingSchema.parse({
      version: 1,
      stage: { widthM: 10, depthM: 8 },
      camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0 },
    });
    expect(parsed).toMatchObject({
      actors: [],
      camera: { shotSize: "medium", endPose: null },
    });
  });

  it("rejects type errors (类型错误)", () => {
    expect(() =>
      StoryboardBlockingSchema.parse({ ...validPopulated, stage: { widthM: "10", depthM: 8 } }),
    ).toThrow();
  });

  it("rejects out-of-bounds coordinates (越界)", () => {
    expect(() =>
      StoryboardBlockingSchema.parse({ ...validPopulated, stage: { widthM: 0, depthM: 8 } }),
    ).toThrow();
    expect(() =>
      StoryboardBlockingSchema.parse({
        ...validPopulated,
        actors: [{ ...validPopulated.actors[0], facingDeg: 360 }],
      }),
    ).toThrow();
  });

  it("rejects missing required fields without defaults (缺字段)", () => {
    expect(() =>
      StoryboardBlockingSchema.parse({ version: 1, camera: validPopulated.camera }),
    ).toThrow();
  });

  it("rejects unknown extra fields (多余字段, strict)", () => {
    expect(() => StoryboardBlockingSchema.parse({ ...validPopulated, extra: true })).toThrow();
  });

  it("rejects duplicate actors[].id (重复 id)", () => {
    expect(() =>
      StoryboardBlockingSchema.parse({
        ...validPopulated,
        actors: [validPopulated.actors[0], { ...validPopulated.actors[0] }],
      }),
    ).toThrow();
  });
});
