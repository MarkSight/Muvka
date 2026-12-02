"use client";

/**
 * 上传音效对话框（D-413 / D-414 / D-422）：文件、层与类别、授权类型与声明 → 规范化 + 技术校验 → 入库。
 *
 * 数据通道：本表单 → `POST sound-library/upload`（multipart：`file / title / layer / category / licenseKind /
 * attribution? / sourceNote? / declared / loopable`）；规范化与 ffmpeg 测量在服务端完成，不合格时 422
 * `sound_qa_failed` 带全部原因（`codes`），这里逐条翻成白话，什么都不入库。
 * 授权：只有自制 / CC0 / CC BY / 商业授权四种；刻意不提供 NC / ND / 未知选项并在旁边说明原因；
 * CC BY 必须填署名；必须勾选声明。缺任何一项提交按钮禁用。
 * 类别：环境声 / 音效用分类表里同层的类别，配乐用情绪桶；换层时重置类别，避免提交层与类别对不上（`invalid_category`）。
 * 循环：音效是一次性的，不提供循环选项；环境声与配乐默认可无缝循环，可取消勾选。
 */
import { FormDialog } from "@/components/FormDialog";
import { soundQaCodeText } from "@/lib/client/diagnosticCodeText";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { soundCategoryLabel, soundLibraryQueryKey } from "@/lib/client/soundLibrary";
import { useI18n } from "@/lib/i18n/provider";
import {
  MUSIC_BUCKET_IDS,
  SOUND_CATEGORIES,
  SOUND_LICENSE_KINDS,
  type SoundLibraryLayer,
} from "@muvka/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

const LAYERS: readonly SoundLibraryLayer[] = ["ambient", "sfx", "music"];

function categoriesFor(layer: SoundLibraryLayer): string[] {
  if (layer === "music") return [...MUSIC_BUCKET_IDS];
  return SOUND_CATEGORIES.filter((category) => category.layer === layer).map(
    (category) => category.id,
  );
}

export function SoundUploadDialog({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const action = useServerAction();
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [layer, setLayer] = useState<SoundLibraryLayer>("ambient");
  const [category, setCategory] = useState(() => categoriesFor("ambient")[0] ?? "");
  const [licenseKind, setLicenseKind] = useState<(typeof SOUND_LICENSE_KINDS)[number]>("own");
  const [attribution, setAttribution] = useState("");
  const [sourceNote, setSourceNote] = useState("");
  const [loopable, setLoopable] = useState(true);
  const [declared, setDeclared] = useState(false);

  const licenseLabels = {
    own: t.soundLicenseOwn,
    cc0: t.soundLicenseCc0,
    cc_by: t.soundLicenseCcBy,
    commercial_license: t.soundLicenseCommercial,
  } as const;
  const layerLabels: Record<SoundLibraryLayer, string> = {
    ambient: t.soundLayerAmbient,
    sfx: t.soundLayerSfx,
    music: t.soundLayerMusic,
  };
  const ready =
    file !== null &&
    title.trim() !== "" &&
    category !== "" &&
    declared &&
    (licenseKind !== "cc_by" || attribution.trim() !== "");

  function changeLayer(next: SoundLibraryLayer) {
    setLayer(next);
    setCategory(categoriesFor(next)[0] ?? "");
  }

  async function submit() {
    if (!file) return;
    const form = new FormData();
    form.set("file", file);
    form.set("title", title.trim());
    form.set("layer", layer);
    form.set("category", category);
    form.set("licenseKind", licenseKind);
    if (licenseKind === "cc_by") form.set("attribution", attribution.trim());
    if (sourceNote.trim()) form.set("sourceNote", sourceNote.trim());
    form.set("declared", declared ? "true" : "false");
    form.set("loopable", layer !== "sfx" && loopable ? "true" : "false");
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/sound-library/upload`, {
        method: "POST",
        body: form,
      }),
    );
    if (!done) return;
    queryClient.invalidateQueries({ queryKey: soundLibraryQueryKey(projectId) });
    onClose();
  }

  return (
    <FormDialog title={t.soundUploadDialogTitle} onClose={onClose}>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.soundUploadFileLabel}
        <input
          className="input w-full"
          type="file"
          accept="audio/wav,audio/mpeg,audio/mp4,audio/x-m4a,audio/ogg,.wav,.mp3,.m4a,.ogg"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
      </label>
      <p className="text-12 text-fg-subtle">{t.soundUploadLimits}</p>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.soundUploadTitleLabel}
        <input
          className="input w-full"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-13 text-fg-muted">
          {t.soundUploadLayerLabel}
          <select
            className="input w-full"
            value={layer}
            onChange={(event) => changeLayer(event.target.value as SoundLibraryLayer)}
          >
            {LAYERS.map((value) => (
              <option key={value} value={value}>
                {layerLabels[value]}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-13 text-fg-muted">
          {t.soundUploadCategoryLabel}
          <select
            className="input w-full"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          >
            {categoriesFor(layer).map((id) => (
              <option key={id} value={id}>
                {soundCategoryLabel(id, t)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {layer !== "sfx" && (
        <label className="flex items-center gap-2 text-13 text-fg">
          <input
            type="checkbox"
            checked={loopable}
            onChange={(event) => setLoopable(event.target.checked)}
          />
          {t.soundUploadLoopable}
        </label>
      )}
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.soundUploadLicenseLabel}
        <select
          className="input w-full"
          value={licenseKind}
          onChange={(event) => setLicenseKind(event.target.value as typeof licenseKind)}
        >
          {SOUND_LICENSE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {licenseLabels[kind]}
            </option>
          ))}
        </select>
      </label>
      <p className="text-12 text-fg-subtle">{t.soundNoNcNotice}</p>
      {licenseKind === "cc_by" && (
        <label className="block space-y-1 text-13 text-fg-muted">
          {t.soundUploadAttributionLabel}
          <input
            className="input w-full"
            value={attribution}
            onChange={(event) => setAttribution(event.target.value)}
          />
        </label>
      )}
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.soundUploadSourceNoteLabel}
        <input
          className="input w-full"
          value={sourceNote}
          onChange={(event) => setSourceNote(event.target.value)}
        />
      </label>
      <label className="flex items-start gap-2 text-13 text-fg">
        <input
          type="checkbox"
          className="mt-1"
          checked={declared}
          onChange={(event) => setDeclared(event.target.checked)}
        />
        {t.soundUploadDeclaration}
      </label>
      {action.failure && (
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          <p>{actionFailureText(action.failure, t)}</p>
          {action.failure.codes.length > 0 && (
            <ul className="list-disc pl-4">
              {action.failure.codes.map((code) => (
                <li key={code}>{soundQaCodeText(code, t)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.cancel}
        </button>
        <button type="button" className="btn" disabled={!ready || action.busy} onClick={submit}>
          {action.busy && <Loader2 size={12} className="animate-spin" />}
          {t.soundUploadSubmit}
        </button>
      </div>
    </FormDialog>
  );
}
