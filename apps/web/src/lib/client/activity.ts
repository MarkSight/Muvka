export type ActivityKind = "text" | "image" | "video" | "tts";

const counts: Record<ActivityKind, number> = {
  text: 0,
  image: 0,
  video: 0,
  tts: 0,
};

const listeners = new Set<() => void>();
let snapshot: Record<ActivityKind, number> = { ...counts };

function emit() {
  snapshot = { ...counts };
  for (const listener of listeners) listener();
}

export function subscribeActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function activitySnapshot(): Record<ActivityKind, number> {
  return snapshot;
}

export function isActivityBusy(kind: ActivityKind): boolean {
  return counts[kind] > 0;
}

export function beginActivity(kind: ActivityKind): () => void {
  counts[kind] += 1;
  emit();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    counts[kind] = Math.max(0, counts[kind] - 1);
    emit();
  };
}

export function activityKindForRequest(path: string, method = "GET"): ActivityKind | null {
  if (method.toUpperCase() === "GET") return null;
  const pathname = path.split("?")[0] ?? path;
  if (/\/agent\/stream$/.test(pathname)) return "text";
  if (/\/novel\/(bible|outline|chapters\/write)$/.test(pathname)) return "text";
  if (/\/chapters\/extract$/.test(pathname)) return "text";
  if (/\/episodes\/[^/]+\/extract$/.test(pathname)) return "text";
  if (/\/tracks\/prompt$/.test(pathname)) return "video";
  if (/\/prompts\/generate$/.test(pathname)) return "text";
  if (/\/assets\/generate$/.test(pathname)) return "image";
  if (/\/storyboards\/generate$/.test(pathname)) return "image";
  if (/\/canvas\/edit$/.test(pathname)) return "image";
  if (/\/tracks\/generate$/.test(pathname)) return "video";
  if (/\/storyboards\/tts$/.test(pathname)) return "tts";
  return null;
}

export function clearActivitiesForTest(): void {
  for (const key of Object.keys(counts) as ActivityKind[]) counts[key] = 0;
  snapshot = { ...counts };
  listeners.clear();
}
