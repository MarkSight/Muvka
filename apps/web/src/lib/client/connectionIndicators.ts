/**
 * 连接状态灯的共用逻辑：要显示哪几个模型模态，以及当前哪些模态有任务在跑。
 *
 * 数据通道：调用方（项目工作区侧栏与创作首页顶栏，2026-09-13 起共用同一个指示灯）把任务列表传进来 →
 * 本模块投影成模态集合 → `ConnectionStatusLight` 渲染。一处实现供所有界面复用，不在各页面重写。
 * 边界：只做投影，不发请求、不订阅任务流；显示文案从字典取。
 * 不变量：`connectionEntries` 的返回顺序固定为文本、图像、视频、语音，界面按这个顺序排灯，
 * 测试也按这个顺序断言。
 */
import { type ModelKind, modelKindForTask } from "@muvka/shared";
import { DICTIONARIES, type Dict, type Locale } from "../i18n/dictionaries";

/** 判定忙碌所需的最小任务形状，只用到类型、状态与关联对象。 */
interface TaskLike {
  type: string;
  state: string;
  /** 任务关联对象；`prompt_generation` 靠它区分这次出图还是出视频。 */
  relatedObject?: { kind: string; id: string } | null;
}

/** 状态灯展示的四个模态；语音识别没有状态灯，不在其中。 */
type IndicatorKind = Exclude<ModelKind, "transcription">;

/** 模态 → 字典 key；`Dict` 的类型约束保证这些 key 一定存在。 */
const MODEL_KIND_LABEL_KEYS: Record<ModelKind, keyof Dict> = {
  text: "modelKindText",
  image: "modelKindImage",
  video: "modelKindVideo",
  tts: "modelKindTts",
  transcription: "modelKindTranscription",
};

/**
 * 四个模态及其显示名，顺序固定（文本、图像、视频、语音）。
 *
 * `labels` 不传时按 `locale` 从内置字典取；`locale` 不是已知语言时退回英文。
 */
export function connectionEntries(
  locale: string,
  labels?: Dict,
): { key: IndicatorKind; label: string }[] {
  const dict = labels ?? DICTIONARIES[isLocale(locale) ? locale : "en"];
  return [
    { key: "text", label: dict[MODEL_KIND_LABEL_KEYS.text] },
    { key: "image", label: dict[MODEL_KIND_LABEL_KEYS.image] },
    { key: "video", label: dict[MODEL_KIND_LABEL_KEYS.video] },
    { key: "tts", label: dict[MODEL_KIND_LABEL_KEYS.tts] },
  ];
}

/** 语言白名单必须与 `DICTIONARIES` 的键一致；不在这里的语言会退回英文而不是报错。 */
function isLocale(locale: string): locale is Locale {
  return locale === "en" || locale === "zh" || locale === "ja";
}

/**
 * 从任务列表算出当前有任务在跑的模态集合。
 *
 * 只认 `pending` 与 `running` 两个状态，已结束、失败、取消都不算忙。
 * 任务类型到模态的映射交给 `modelKindForTask`；返回 null 的本地任务（合成、交付检查等）不计入，
 * 所以本地任务跑起来不会点亮任何一盏灯。
 */
export function busyKindsFromTasks(tasks: TaskLike[]): Set<ModelKind> {
  const busy = new Set<ModelKind>();
  for (const task of tasks) {
    if (task.state !== "pending" && task.state !== "running") continue;
    const kind = modelKindForTask({
      type: task.type,
      relatedObjectKind: task.relatedObject?.kind,
    });
    if (kind) busy.add(kind);
  }
  return busy;
}

/** 接口返回的连接状态；`null` 表示该模态没有配置任何连接。 */
export interface ConnectionIndicatorState {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

/**
 * 状态点 tooltip / aria-label 的人话说明：把「已连接 / 失败 / 未测试 / 忙碌 / 未配置」各自的含义写清楚，
 * 不再向用户露出字面 `?`。忙碌优先于连接态——忙时圆点本身就换成了旋转圈，说明也得跟着变。
 */
export function connectionStatusDescription(
  dict: Dict,
  label: string,
  conn: ConnectionIndicatorState | null,
  busy: boolean,
): string {
  if (busy) {
    return `${label}${conn ? `: ${conn.providerName}` : ""} — ${dict.connStatusBusy}`;
  }
  if (!conn) return `${label} — ${dict.connStatusNotConfigured}`;
  const meaning =
    conn.state === "connected"
      ? dict.connStatusConnected
      : conn.state === "disconnected"
        ? dict.connStatusDisconnected
        : dict.connStatusUntested;
  return `${label}: ${conn.providerName} — ${meaning}`;
}
