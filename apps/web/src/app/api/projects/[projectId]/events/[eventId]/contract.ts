import { z } from "zod";

export const PatchBody = z.object({
  action: z.enum(["confirm", "reject", "unreject", "edit"]),
  characters: z.array(z.string()).optional(),
  coreEvent: z.string().min(1).optional(),
  mainPlotRelevance: z.number().min(0).max(10).optional(),
  informationDensity: z.number().min(0).max(10).optional(),
  estimatedDurationSec: z.number().int().nonnegative().optional(),
  emotionalIntensity: z.number().min(0).max(10).optional(),
  adaptationValue: z.number().min(0).max(10).optional(),
  notes: z.string().optional(),
});

export type EventPatchInput = z.infer<typeof PatchBody>;
