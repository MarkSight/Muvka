"use client";

import { MentionTextarea } from "@/components/MentionTextarea";
import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import {
  type AssetQualityPrecheckResult,
  precheckAssetImage,
  precheckWarningKeys,
} from "@/lib/client/assetQualityPrecheck";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, X } from "lucide-react";
import React, { useState } from "react";

/** Minimal create form: a name is enough, an optional reference image is
 *  layered on top. The previous prompt/three-view entry survives as a collapsible
 *  advanced section. A same-name existing asset is reused server-side, never an error. */
export function CreateAssetDialog({
  projectId,
  defaultType,
  onClose,
}: {
  projectId: string;
  defaultType: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // §5.6: form dialog. The modal shell is the shared `useModalDialog` owner
  // (native <dialog> → focus trap / Esc / focus restore); the `close` event is
  // bridged back to `onClose` so Esc and the cancel button share one path.
  const dialogRef = useModalDialog(true, onClose);
  const simpleType =
    defaultType === "character" || defaultType === "scene" || defaultType === "prop"
      ? defaultType
      : "character";
  const [type, setType] = useState<"character" | "scene" | "prop">(simpleType);
  const [name, setName] = useState("");
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  const [precheck, setPrecheck] = useState<AssetQualityPrecheckResult | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function selectReferenceFile(file: File | null) {
    setReferenceFile(file);
    if (!file) {
      setPrecheck(null);
      return;
    }
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      if (!context) {
        bitmap.close();
        setPrecheck(null);
        return;
      }
      context.drawImage(bitmap, 0, 0);
      const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height);
      bitmap.close();
      setPrecheck(precheckAssetImage(imageData));
    } catch {
      setPrecheck(precheckAssetImage(null));
    }
  }

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (referenceFile) {
        const form = new FormData();
        form.set("file", referenceFile);
        form.set("type", type);
        form.set("name", trimmed);
        const response = await fetch(`/api/projects/${projectId}/assets/upload`, {
          method: "POST",
          body: form,
        });
        const result = (await response.json()) as { asset?: { id: string }; error?: string };
        if (!response.ok) throw new Error(result.error ?? `upload_failed_${response.status}`);
      } else {
        await api(`/api/projects/${projectId}/assets`, {
          method: "POST",
          json: { type, name: trimmed, prompt },
        });
      }
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "create_failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.newAsset}
      className="relative z-10 m-auto max-h-[85dvh] w-full space-y-4 overflow-y-auto rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)]"
      style={{ maxWidth: "min(480px, calc(100vw - 32px))" }}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-18 font-medium text-fg-heading">{t.newAsset}</h2>
          <p className="text-14 text-fg-muted">{t.assetNameRequired}</p>
        </div>
        <button
          type="button"
          className="btn-ghost btn-xs shrink-0 text-fg-muted"
          onClick={onClose}
          aria-label={t.close}
        >
          <X size={16} />
        </button>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-13 text-fg-muted">
          {t.assetType}
          <select
            className="input w-full"
            value={type}
            onChange={(event) => setType(event.target.value as "character" | "scene" | "prop")}
          >
            <option value="character">{t.characters}</option>
            <option value="scene">{t.scenes}</option>
            <option value="prop">{t.props}</option>
          </select>
        </label>
        <label className="space-y-1 text-13 text-fg-muted">
          {t.assetName} <span className="text-status-danger-fg">*</span>
          <input
            className="input w-full"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t.assetName}
          />
        </label>
      </div>

      <label className="block space-y-1 text-13 text-fg-muted">
        <span className="flex items-center gap-1.5">
          {t.referenceImageOptional}
          <span className="chip bg-chip text-fg-subtle">{t.referenceImage} · 1</span>
        </span>
        <span
          className="flex min-h-12 cursor-pointer items-center justify-center rounded-lg border border-dashed border-line px-3 py-2 text-center text-13 text-fg-subtle transition-colors hover:border-accent"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            selectReferenceFile(event.dataTransfer.files?.[0] ?? null);
          }}
        >
          <input
            className="sr-only"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(event) => selectReferenceFile(event.target.files?.[0] ?? null)}
          />
          {referenceFile ? referenceFile.name : t.dropReferenceImage}
        </span>
        {precheck && (
          <span className="block pt-1 text-12">
            {precheck.overall === "pass" && (
              <span className="text-status-success-fg">{t.precheckPassed}</span>
            )}
            {precheck.overall === "warn" && (
              <span className="text-status-warning-fg">
                {precheckWarningKeys(precheck).map((key) => (
                  <span
                    key={key}
                    className={key === "precheckUndetected" ? "block text-fg-subtle" : "block"}
                  >
                    {t[key]}
                  </span>
                ))}
              </span>
            )}
            {precheck.overall === "undetected" && (
              <span className="text-fg-subtle">{t.precheckUndetected}</span>
            )}
          </span>
        )}
      </label>

      <button
        type="button"
        className="btn-ghost flex w-full items-center justify-between"
        onClick={() => setAdvancedOpen((open) => !open)}
      >
        <span>{t.advanced}</span>
        <span>{advancedOpen ? "▾" : "▸"}</span>
      </button>
      {advancedOpen && (
        <MentionTextarea
          projectId={projectId}
          className="input min-h-32 w-full resize-y text-14"
          placeholder={t.prompt}
          value={prompt}
          onChange={setPrompt}
        />
      )}

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.cancel}
        </button>
        <button type="button" className="btn" disabled={!name.trim() || busy} onClick={submit}>
          {busy && <Loader2 size={12} className="animate-spin" />}
          {t.save}
        </button>
      </div>
    </dialog>
  );
}
