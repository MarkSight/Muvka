import { z } from "zod";
import { TaskState, TaskType } from "./enums.js";

/** A unified async task — every generation/extraction/export job becomes one. */
export const TaskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: TaskType,
  /** what the task operates on, e.g. { kind: "asset", id: "..." } */
  relatedObject: z
    .object({
      kind: z.string(),
      id: z.string(),
    })
    .nullable()
    .default(null),
  model: z.string().nullable().default(null),
  description: z.string().default(""),
  state: TaskState.default("pending"),
  startTime: z.number().nullable().default(null),
  endTime: z.number().nullable().default(null),
  failureReason: z.string().nullable().default(null),
  retryCount: z.number().int().nonnegative().default(0),
  maxRetries: z.number().int().nonnegative().default(2),
  /** arbitrary payload the worker needs to run the job */
  payload: z.record(z.unknown()).default({}),
  createdAt: z.number(),
});
export type Task = z.infer<typeof TaskSchema>;
