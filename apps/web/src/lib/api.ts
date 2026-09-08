import { activityKindForRequest, beginActivity } from "./client/activity";

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const method = rest.method ?? (json !== undefined ? "POST" : "GET");
  const activityKind = activityKindForRequest(path, method);
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(path, {
        ...rest,
        method,
        headers: { "Content-Type": "application/json", ...rest.headers },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    } catch {
      // Server unreachable / network failure — fetch rejected without a Response.
      throw new Error("network_unreachable");
    }
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `request_failed_${res.status}`);
    return data;
  } finally {
    endActivity?.();
  }
}
