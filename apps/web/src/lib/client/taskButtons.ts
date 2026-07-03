export interface TaskLike {
  id?: string;
  type: string;
  state: string;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  payload?: Record<string, unknown>;
  failureReason?: string | null;
  createdAt?: number;
}

export function isActiveTask(task: TaskLike): boolean {
  return task.state === "pending" || task.state === "running";
}

export function latestObjectPromptFailure(
  tasks: TaskLike[],
  relatedObject: { kind: string; id: string },
): string | null {
  const terminal = tasks
    .filter(
      (task) =>
        task.type === "prompt_generation" &&
        (task.state === "failed" || task.state === "succeeded") &&
        relatedObjectKey(task.relatedObject) === relatedObjectKey(relatedObject),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return terminal?.state === "failed" ? (terminal.failureReason ?? null) : null;
}

export function isCreativeDocumentTaskActive(
  tasks: TaskLike[],
  target: string,
  episodeId?: string,
): boolean {
  return tasks.some(
    (task) =>
      ACTIVE_TASK_STATES.has(task.state) &&
      task.type === "creative_document_generation" &&
      task.payload?.target === target &&
      (episodeId === undefined || task.payload?.episodeId === episodeId),
  );
}

export function latestCreativeDocumentFailure(
  tasks: TaskLike[],
  target: string,
  episodeId?: string,
): string | null {
  const task = tasks
    .filter(
      (candidate) =>
        candidate.type === "creative_document_generation" &&
        candidate.payload?.target === target &&
        (candidate.state === "failed" || candidate.state === "succeeded") &&
        (episodeId === undefined || candidate.payload?.episodeId === episodeId),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return task?.state === "failed" ? (task.failureReason ?? null) : null;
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

export function promptButtonLabel(
  labels: { generatePrompt: string; regeneratePrompt: string },
  hasPrompt: boolean,
): string {
  return hasPrompt ? labels.regeneratePrompt : labels.generatePrompt;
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
