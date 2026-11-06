/**
 * 客户端「哪类生成正在跑」的内存信号，模型连接指示灯靠它显示哪个模态在忙。
 *
 * 数据通道：`api()` 对非 GET 请求调 `beginActivity` → 本模块按模态计数 → `subscribeActivity` 的订阅者
 * （`ConnectionStatusLight` 一类）。
 * 边界：只统计本页发出的请求，看不到其他标签页或后台 worker；刷新页面即清零，不发请求也不落库。
 * 不变量：
 *   1. 每次通知前都换一个新的 `snapshot` 对象，订阅者按引用比较就能发现变化；
 *   2. `beginActivity` 返回的结束函数可重复调用，只有第一次生效，计数不会减到负数。
 */

/** 会占用模型连接的四个模态；与 `ConnectionStatusLight` 的指示灯一一对应。 */
export type ActivityKind = "text" | "image" | "video" | "tts";

/** 各模态当前并发请求数；`snapshot` 是它的只读副本。 */
const counts: Record<ActivityKind, number> = {
  text: 0,
  image: 0,
  video: 0,
  tts: 0,
};

const listeners = new Set<() => void>();
let snapshot: Record<ActivityKind, number> = { ...counts };

/** 先换快照再逐个通知，保证订阅者读到的就是这次变化后的值。 */
function emit() {
  snapshot = { ...counts };
  for (const listener of listeners) listener();
}

/** 订阅计数变化，返回退订函数；回调不带参数，订阅者自己用 {@link activitySnapshot} 取当前值。 */
export function subscribeActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 当前各模态的并发请求数；每次变化都是新对象，可直接当 React 的依赖值比较。 */
export function activitySnapshot(): Record<ActivityKind, number> {
  return snapshot;
}

/** 该模态是否至少有一个本页发出的请求在跑。 */
export function isActivityBusy(kind: ActivityKind): boolean {
  return counts[kind] > 0;
}

/**
 * 记一次请求开始，返回结束函数。
 *
 * 结束函数幂等：重复调用只有第一次减计数，所以「成功」与「失败」两条分支都调它也不会减多。
 */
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

/**
 * 按请求路径判定这次调用占用哪类模型连接；`GET` 与未登记的路径返回 null。
 *
 * 规则是路径后缀匹配，与 `app/api` 下实际路由一一对应：新增生成入口要在这里同步登记，否则指示灯不亮。
 * 返回 null 表示不从模型侧产生负载，不是「未知错误」。
 */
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
  if (/\/tracks\/generate$/.test(pathname)) return "video";
  if (/\/storyboards\/tts$/.test(pathname)) return "tts";
  if (/\/media-candidates\/[^/]+\/refine$/.test(pathname)) return "image";
  if (/\/assets\/[^/]+\/derive-view$/.test(pathname)) return "image";
  if (/\/breakdowns$/.test(pathname)) return "text";
  return null;
}

/** 测试专用清场：计数、快照与订阅者一起清掉；生产代码不调用。 */
export function clearActivitiesForTest(): void {
  for (const key of Object.keys(counts) as ActivityKind[]) counts[key] = 0;
  snapshot = { ...counts };
  listeners.clear();
}
