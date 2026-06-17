export type WarmupStepStatus = "running" | "completed" | "failed";

export interface WarmupStepSnapshot {
  name: string;
  status: WarmupStepStatus;
  durationMs?: number;
  error?: string;
}

interface WarmupStepState extends WarmupStepSnapshot {
  promise?: Promise<void>;
}

interface WarmupControllerOptions {
  now?: () => number;
}

export interface WarmupController {
  runOnce(name: string, step: () => void | Promise<void>): Promise<void>;
  snapshot(): { steps: WarmupStepSnapshot[] };
}

export function createWarmupController(options: WarmupControllerOptions = {}): WarmupController {
  const now = options.now ?? (() => performance.now());
  const steps = new Map<string, WarmupStepState>();

  return {
    async runOnce(name, step) {
      const existing = steps.get(name);
      if (existing?.status === "completed") return;
      if (existing?.status === "running" && existing.promise) return existing.promise;

      const startedAt = now();
      const state: WarmupStepState = { name, status: "running" };
      const promise = Promise.resolve()
        .then(step)
        .then(() => {
          steps.set(name, {
            name,
            status: "completed",
            durationMs: now() - startedAt,
          });
        })
        .catch((err) => {
          steps.set(name, {
            name,
            status: "failed",
            durationMs: now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        });
      state.promise = promise;
      steps.set(name, state);
      return promise;
    },
    snapshot() {
      return {
        steps: [...steps.values()].map(({ promise: _promise, ...step }) => step),
      };
    },
  };
}

export const serverWarmup = createWarmupController();
