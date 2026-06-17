export interface MeasureRecord {
  name: string;
  durationMs: number;
}

type Now = () => number;

interface MeasureOptions {
  now?: Now;
  onMeasure?: (record: MeasureRecord) => void;
}

const defaultNow = () => performance.now();

function shouldLogPerf(): boolean {
  return process.env.MARKARTLAND_PERF_LOG === "1";
}

export function summarizeMeasures(records: MeasureRecord[]): string {
  return records.map((record) => `${record.name}=${Math.round(record.durationMs)}ms`).join(" ");
}

export function measured<T>(name: string, fn: () => T, options: MeasureOptions = {}): T {
  const now = options.now ?? defaultNow;
  const start = now();
  try {
    return fn();
  } finally {
    const record = { name, durationMs: now() - start };
    options.onMeasure?.(record);
    if (shouldLogPerf()) console.info(`[perf] ${summarizeMeasures([record])}`);
  }
}

export async function measuredAsync<T>(
  name: string,
  fn: () => Promise<T>,
  options: MeasureOptions = {},
): Promise<T> {
  const now = options.now ?? defaultNow;
  const start = now();
  try {
    return await fn();
  } finally {
    const record = { name, durationMs: now() - start };
    options.onMeasure?.(record);
    if (shouldLogPerf()) console.info(`[perf] ${summarizeMeasures([record])}`);
  }
}
