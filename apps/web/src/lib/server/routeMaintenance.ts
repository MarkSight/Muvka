import { measured } from "./perf";

interface ScheduledMaintenance {
  lastRunAt: number;
  running: boolean;
}

const projectMaintenance = new Map<string, ScheduledMaintenance>();

export function scheduleMaintenance(
  key: string,
  step: () => void,
  options: { ttlMs?: number; delayMs?: number } = {},
): void {
  const ttlMs = options.ttlMs ?? 60_000;
  const delayMs = options.delayMs ?? 50;
  const now = Date.now();
  const existing = projectMaintenance.get(key);
  if (existing?.running) return;
  if (existing && now - existing.lastRunAt < ttlMs) return;

  projectMaintenance.set(key, { lastRunAt: now, running: true });
  setTimeout(() => {
    try {
      measured(key, step);
      projectMaintenance.set(key, { lastRunAt: Date.now(), running: false });
    } catch (err) {
      projectMaintenance.set(key, { lastRunAt: 0, running: false });
      console.warn(`[warmup] ${key} failed`, err);
    }
  }, delayMs);
}

export function clearScheduledMaintenance(): void {
  projectMaintenance.clear();
}
