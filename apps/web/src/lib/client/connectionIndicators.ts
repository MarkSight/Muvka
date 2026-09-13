import { type ModelKind, modelKindForTask } from "@markartland/shared";
import { DICTIONARIES, type Dict, type Locale } from "../i18n/dictionaries";

/**
 * Shared logic behind the connection status light (ConnectionStatusLight):
 * which model kinds to show, and which of them currently have a task in
 * flight. Used by both the project workspace sidebar and the creation home
 * top bar (2026-09-13) — one indicator, reused everywhere instead of
 * reimplemented per surface.
 */

interface TaskLike {
  type: string;
  state: string;
  relatedObject?: { kind: string; id: string } | null;
}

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
    const kind = modelKindForTask({
      type: task.type,
      relatedObjectKind: task.relatedObject?.kind,
    });
    if (kind) busy.add(kind);
  }
  return busy;
}
