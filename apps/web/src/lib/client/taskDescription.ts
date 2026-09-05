import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";

interface DescribedTask {
  description: string;
  payload?: Record<string, unknown> | null;
}

/**
 * Resolves a task's user-visible description in the active locale. Task
 * creation stores a locale-neutral handle in `payload.desc`
 * (`{ key, params }` → `taskDesc_${key}` dictionary template); rows without
 * one — agent-initiated tasks, older data — fall back to the stored
 * English-baseline description.
 */
export function taskDescription(t: Dict, task: DescribedTask): string {
  const desc = task.payload?.desc;
  if (desc && typeof desc === "object" && !Array.isArray(desc)) {
    const spec = desc as { key?: unknown; params?: unknown };
    if (typeof spec.key === "string") {
      const template = (t as Record<string, string>)[`taskDesc_${spec.key}`];
      if (template) {
        const params =
          spec.params && typeof spec.params === "object" && !Array.isArray(spec.params)
            ? (spec.params as Record<string, string | number>)
            : {};
        return interpolateMessage(template, params);
      }
    }
  }
  return task.description;
}
