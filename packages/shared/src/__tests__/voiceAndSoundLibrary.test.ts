import { describe, expect, it } from "vitest";
import {
  ProjectSoundChoiceSchema,
  SoundLibraryEntrySchema,
  SoundLicenseSchema,
  VoiceProfileConsentSchema,
  VoiceProfileSchema,
} from "../index.js";

const declared = { declaredByUserId: "u1", declaredAt: 1 };

describe("VoiceProfileConsentSchema", () => {
  it("accepts synthetic and the two real-voice declarations", () => {
    expect(VoiceProfileConsentSchema.safeParse({ kind: "synthetic" }).success).toBe(true);
    expect(VoiceProfileConsentSchema.safeParse({ kind: "own_voice", ...declared }).success).toBe(
      true,
    );
    expect(
      VoiceProfileConsentSchema.safeParse({
        kind: "authorized_speaker",
        speakerName: "A",
        ...declared,
      }).success,
    ).toBe(true);
  });
  it("rejects a real-voice declaration without declarer or an unknown kind", () => {
    expect(VoiceProfileConsentSchema.safeParse({ kind: "own_voice" }).success).toBe(false);
    expect(VoiceProfileConsentSchema.safeParse({ kind: "unknown", ...declared }).success).toBe(
      false,
    );
  });
});

describe("VoiceProfileSchema", () => {
  const base = {
    id: "vp1",
    projectId: "p1",
    name: "林晚 · 设计 1",
    sourceKind: "designed",
    designInstructions: "年轻女声",
    consent: { kind: "synthetic" },
    createdAt: 1,
    updatedAt: 1,
  };
  it("defaults to a draft without an anchor", () => {
    const parsed = VoiceProfileSchema.parse(base);
    expect(parsed.state).toBe("draft");
    expect(parsed.anchorMediaVersionId).toBeNull();
    expect(parsed.anchorTranscript).toBe("");
  });
  it("requires an anchor once ready", () => {
    expect(VoiceProfileSchema.safeParse({ ...base, state: "ready" }).success).toBe(false);
    expect(
      VoiceProfileSchema.safeParse({ ...base, state: "ready", anchorMediaVersionId: "mv1" })
        .success,
    ).toBe(true);
  });
  it("ties consent kind to the source kind", () => {
    expect(
      VoiceProfileSchema.safeParse({
        ...base,
        sourceKind: "uploaded",
        consent: { kind: "synthetic" },
      }).success,
    ).toBe(false);
    expect(
      VoiceProfileSchema.safeParse({
        ...base,
        designInstructions: null,
        sourceKind: "uploaded",
        consent: { kind: "own_voice", ...declared },
      }).success,
    ).toBe(true);
    expect(
      VoiceProfileSchema.safeParse({ ...base, consent: { kind: "own_voice", ...declared } })
        .success,
    ).toBe(false);
  });
  it("needs design instructions for designed and a preset id for preset", () => {
    expect(VoiceProfileSchema.safeParse({ ...base, designInstructions: null }).success).toBe(false);
    expect(
      VoiceProfileSchema.safeParse({ ...base, sourceKind: "preset", designInstructions: null })
        .success,
    ).toBe(false);
    expect(
      VoiceProfileSchema.safeParse({
        ...base,
        sourceKind: "preset",
        designInstructions: null,
        sourceVoiceId: "vivian",
      }).success,
    ).toBe(true);
  });
});

describe("SoundLicenseSchema", () => {
  it("only accepts own, cc0, cc_by and commercial_license", () => {
    for (const kind of ["own", "cc0", "commercial_license"]) {
      expect(SoundLicenseSchema.safeParse({ kind, ...declared }).success).toBe(true);
    }
    for (const kind of ["cc_by_nc", "cc_by_nd", "unknown"]) {
      expect(SoundLicenseSchema.safeParse({ kind, ...declared }).success).toBe(false);
    }
  });
  it("requires attribution for cc_by", () => {
    expect(SoundLicenseSchema.safeParse({ kind: "cc_by", ...declared }).success).toBe(false);
    expect(
      SoundLicenseSchema.safeParse({ kind: "cc_by", attribution: "Author", ...declared }).success,
    ).toBe(true);
  });
});

describe("SoundLibraryEntrySchema", () => {
  const base = {
    id: "se1",
    projectId: "p1",
    mediaVersionId: "mv1",
    layer: "ambient",
    category: "amb.room_tone",
    source: "procedural",
    license: { kind: "own", ...declared },
    createdAt: 1,
  };
  it("fills defaults for review, qa and state", () => {
    const parsed = SoundLibraryEntrySchema.parse(base);
    expect(parsed).toMatchObject({
      tags: [],
      loopable: false,
      qaState: "passed",
      listeningReview: "unreviewed",
      state: "active",
    });
  });
  it("rejects unknown layers and sources", () => {
    expect(SoundLibraryEntrySchema.safeParse({ ...base, layer: "voice" }).success).toBe(false);
    expect(SoundLibraryEntrySchema.safeParse({ ...base, source: "scraped" }).success).toBe(false);
  });
});

describe("ProjectSoundChoiceSchema", () => {
  const base = { id: "c1", projectId: "p1", targetKey: "ep1", updatedAt: 1 };
  it("is either a picked entry or an explicit off, never both", () => {
    expect(
      ProjectSoundChoiceSchema.safeParse({
        ...base,
        targetKind: "episode_music",
        entryId: "se1",
        disabled: false,
      }).success,
    ).toBe(true);
    expect(
      ProjectSoundChoiceSchema.safeParse({
        ...base,
        targetKind: "episode_music",
        entryId: null,
        disabled: true,
      }).success,
    ).toBe(true);
    expect(
      ProjectSoundChoiceSchema.safeParse({
        ...base,
        targetKind: "episode_music",
        entryId: "se1",
        disabled: true,
      }).success,
    ).toBe(false);
    expect(
      ProjectSoundChoiceSchema.safeParse({
        ...base,
        targetKind: "episode_music",
        entryId: null,
        disabled: false,
      }).success,
    ).toBe(false);
  });
});
