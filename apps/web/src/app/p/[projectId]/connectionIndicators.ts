type ModelKind = "text" | "image" | "video" | "tts";
type LabelLocale = "en" | "zh" | "ja";

interface TaskLike {
  type: string;
  state: string;
}

const TASK_KIND: Record<string, ModelKind | null> = {
  story_bible_generation: "text",
  chapter_outline_generation: "text",
  chapter_writing: "text",
  chapter_event_extraction: "text",
  asset_extraction: "text",
  video_prompt_generation: "video",
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_generation: "video",
  voice_binding: "tts",
  tts_generation: "tts",
  export: null,
};

const LABELS: Record<LabelLocale, Record<ModelKind, string>> = {
  zh: {
    text: "文本",
    image: "图像",
    video: "视频",
    tts: "语音",
  },
  ja: {
    text: "文章",
    image: "画像",
    video: "動画",
    tts: "音声",
  },
  en: {
    text: "Text",
    image: "Image",
    video: "Video",
    tts: "Voice",
  },
};
const DEFAULT_LABELS = LABELS.en;

export function connectionEntries(locale: string): { key: ModelKind; label: string }[] {
  const labels = isLabelLocale(locale) ? LABELS[locale] : DEFAULT_LABELS;
  return [
    { key: "text", label: labels.text },
    { key: "image", label: labels.image },
    { key: "video", label: labels.video },
    { key: "tts", label: labels.tts },
  ];
}

function isLabelLocale(locale: string): locale is LabelLocale {
  return locale === "en" || locale === "zh" || locale === "ja";
}

export function busyKindsFromTasks(tasks: TaskLike[]): Set<ModelKind> {
  const busy = new Set<ModelKind>();
  for (const task of tasks) {
    if (task.state !== "pending" && task.state !== "running") continue;
    const kind = TASK_KIND[task.type];
    if (kind) busy.add(kind);
  }
  return busy;
}
