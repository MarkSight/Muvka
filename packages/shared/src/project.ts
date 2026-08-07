import { z } from "zod";
import { Locale } from "./enums.js";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
} from "./projectOptions.js";

export const PromoPurposeSchema = z.enum(["ua_creative", "social_short", "official_trailer"]);
export type PromoPurpose = z.infer<typeof PromoPurposeSchema>;
export const DEFAULT_PROMO_PURPOSE: PromoPurpose = "ua_creative";

export type PromoPurposePolicy = {
  gameplayProofRequired: boolean;
  uncertainGate: "manual" | "fail";
  disclosureRequired: boolean;
};

const PROMO_PURPOSE_POLICIES: Record<PromoPurpose, PromoPurposePolicy> = {
  ua_creative: {
    gameplayProofRequired: true,
    uncertainGate: "manual",
    disclosureRequired: false,
  },
  social_short: {
    gameplayProofRequired: false,
    uncertainGate: "manual",
    disclosureRequired: true,
  },
  official_trailer: {
    gameplayProofRequired: true,
    uncertainGate: "fail",
    disclosureRequired: true,
  },
};

export function getPromoPurposePolicy(purpose: PromoPurpose): PromoPurposePolicy {
  return PROMO_PURPOSE_POLICIES[purpose];
}

export function resolvePromoPurpose(input?: {
  projectPurpose?: unknown;
  loopPurpose?: unknown;
}): PromoPurpose {
  const selected = input?.loopPurpose ?? input?.projectPurpose;
  return selected == null ? DEFAULT_PROMO_PURPOSE : PromoPurposeSchema.parse(selected);
}

export type PromoPurposeContentFlags = {
  fakePlayerTestimonial?: boolean;
  impersonatedPerson?: boolean;
  syntheticFootageAsGameplay?: boolean;
};

export type PromoPurposeViolation =
  | "fake_player_testimonial"
  | "impersonated_person"
  | "synthetic_footage_as_gameplay";

/** Hard prohibitions stay machine-checkable and do not vary by promotion purpose. */
export function validatePromoPurposeContent(
  purpose: PromoPurpose,
  content: PromoPurposeContentFlags,
): PromoPurposeViolation[] {
  PromoPurposeSchema.parse(purpose);
  const violations: PromoPurposeViolation[] = [];
  if (content.fakePlayerTestimonial) violations.push("fake_player_testimonial");
  if (content.impersonatedPerson) violations.push("impersonated_person");
  if (content.syntheticFootageAsGameplay) violations.push("synthetic_footage_as_gameplay");
  return violations;
}

export const UserSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** scrypt hash, never the raw password */
  passwordHash: z.string(),
  locale: Locale.default("en"),
  createdAt: z.number(),
});
export type User = z.infer<typeof UserSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string().min(1),
  intro: z.string().default(""),
  /** e.g. "comic_drama" — reserved for future project types */
  projectType: z.string().default("comic_drama"),
  promoPurpose: PromoPurposeSchema.default(DEFAULT_PROMO_PURPOSE),
  artStyle: z.string().default(""),
  directorStyleId: z.string().nullable().default(null),
  genre: z.string().default(""),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
  videoRatio: z.string().default(DEFAULT_VIDEO_RATIO),
  imageQuality: z.string().default(DEFAULT_RESOLUTION),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectCreateSchema = z.object({
  name: z.string().min(1),
  intro: z.string().default(""),
  projectType: z.string().default("comic_drama"),
  promoPurpose: PromoPurposeSchema.default(DEFAULT_PROMO_PURPOSE),
  artStyle: z.enum(PROJECT_ART_STYLE_OPTIONS).default(PROJECT_ART_STYLE_OPTIONS[0]),
  directorStyleId: z.string().nullable().default(null),
  genre: z.enum(PROJECT_GENRE_OPTIONS).default(PROJECT_GENRE_OPTIONS[0]),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
  videoRatio: z.enum(VIDEO_RATIO_OPTIONS).default(DEFAULT_VIDEO_RATIO),
  imageQuality: z.enum(RESOLUTION_OPTIONS).default(DEFAULT_RESOLUTION),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateSchema>;
