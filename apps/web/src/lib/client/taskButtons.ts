export interface TaskLike {
  type: string;
  state: string;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  payload?: Record<string, unknown>;
}

export interface TaskMatch {
  type: string;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  payload?: Record<string, unknown>;
}

const ACTIVE_TASK_STATES = new Set(["pending", "running"]);

export function isEquivalentTaskActive(tasks: TaskLike[], match: TaskMatch): boolean {
  return tasks.some(
    (task) =>
      ACTIVE_TASK_STATES.has(task.state) &&
      task.type === match.type &&
      relatedObjectKey(task.relatedObject) === relatedObjectKey(match.relatedObject ?? null) &&
      (match.model === undefined || (task.model ?? null) === (match.model ?? null)) &&
      (match.payload === undefined || stableJson(task.payload ?? {}) === stableJson(match.payload)),
  );
}

export function taskButtonState(input: {
  label: string;
  activeLabel?: string;
  submittingLabel?: string;
  disabled?: boolean;
  active?: boolean;
  submitting?: boolean;
}): { busy: boolean; disabled: boolean; label: string } {
  if (input.submitting) {
    return {
      busy: true,
      disabled: true,
      label: input.submittingLabel ?? input.activeLabel ?? input.label,
    };
  }
  if (input.active) {
    return { busy: true, disabled: true, label: input.activeLabel ?? input.label };
  }
  return { busy: false, disabled: Boolean(input.disabled), label: input.label };
}

function relatedObjectKey(value: { kind: string; id: string } | null | undefined): string {
  return value ? `${value.kind}:${value.id}` : "";
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, sortJson(child)]),
  );
}
