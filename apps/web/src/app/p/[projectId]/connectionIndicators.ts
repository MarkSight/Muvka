import { DICTIONARIES, type Dict, type Locale } from "../../../lib/i18n/dictionaries";

type ModelKind = "text" | "image" | "video" | "tts";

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
  prompt_generation: "text",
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

const MODEL_KIND_LABEL_KEYS: Record<ModelKind, keyof Dict> = {
  text: "modelKindText",
  image: "modelKindImage",
  video: "modelKindVideo",
  tts: "modelKindTts",
};

export function connectionEntries(
  locale: string,
  labels?: Dict,
): { key: ModelKind; label: string }[] {
  const dict = labels ?? DICTIONARIES[isLocale(locale) ? locale : "en"];
  return [
    { key: "text", label: dict[MODEL_KIND_LABEL_KEYS.text] },
    { key: "image", label: dict[MODEL_KIND_LABEL_KEYS.image] },
    { key: "video", label: dict[MODEL_KIND_LABEL_KEYS.video] },
    { key: "tts", label: dict[MODEL_KIND_LABEL_KEYS.tts] },
  ];
}

function isLocale(locale: string): locale is Locale {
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
