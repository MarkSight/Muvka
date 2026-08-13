import { z } from "zod";

export const EMPTY_STATE_VARIANTS = [
  "action",
  "education",
  "template_gallery",
  "import",
  "celebratory",
] as const;
export const EmptyStateVariantSchema = z.enum(EMPTY_STATE_VARIANTS);
export type EmptyStateVariant = z.infer<typeof EmptyStateVariantSchema>;

export interface EmptyStateCta {
  labelKey: string;
  href?: string;
  onClick?: () => void;
}

export interface EmptyStateTemplate {
  id: string;
  titleKey: string;
  bodyKey?: string;
  onClick?: () => void;
}

export interface EmptyStateSpec {
  variant: EmptyStateVariant;
  iconKey: string;
  titleKey: string;
  bodyKey: string;
  primaryCta?: EmptyStateCta;
  secondaryCta?: EmptyStateCta;
  templates?: EmptyStateTemplate[];
}
