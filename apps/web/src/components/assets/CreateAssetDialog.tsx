"use client";

import { MentionTextarea } from "@/components/MentionTextarea";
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
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/70"
        onClick={onClose}
        aria-label={t.close}
      />
      <div className="panel relative z-10 w-full max-w-lg space-y-4 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white">{t.newAsset}</h2>
            <p className="text-xs text-zinc-500">{t.assetNameRequired}</p>
          </div>
          <button
            type="button"
            className="text-zinc-400 hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} />
          </button>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-zinc-400">
            {t.assetType}
            <select
              className="input min-h-8 w-full py-1 text-sm"
              value={type}
              onChange={(event) => setType(event.target.value as "character" | "scene" | "prop")}
            >
              <option value="character">{t.characters}</option>
              <option value="scene">{t.scenes}</option>
              <option value="prop">{t.props}</option>
            </select>
          </label>
          <label className="space-y-1 text-xs text-zinc-400">
            {t.assetName} <span className="text-red-400">*</span>
            <input
              className="input min-h-8 w-full text-sm"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t.assetName}
            />
          </label>
        </div>

        <label className="block space-y-1 text-xs text-zinc-400">
          <span className="flex items-center gap-1.5">
            {t.referenceImageOptional}
            <span className="chip bg-zinc-800 text-zinc-500">{t.referenceImage} · 1</span>
          </span>
          <span
            className="flex min-h-12 cursor-pointer items-center justify-center rounded-md border border-dashed border-edge px-3 py-2 text-center text-xs text-zinc-500 hover:border-accent"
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
            <span className="block pt-1 text-xs">
              {precheck.overall === "pass" && (
                <span className="text-emerald-400">{t.precheckPassed}</span>
              )}
              {precheck.overall === "warn" && (
                <span className="text-amber-300">
                  {precheckWarningKeys(precheck).map((key) => (
                    <span
                      key={key}
                      className={key === "precheckUndetected" ? "block text-zinc-500" : "block"}
                    >
                      {t[key]}
                    </span>
                  ))}
                </span>
              )}
              {precheck.overall === "undetected" && (
                <span className="text-zinc-500">{t.precheckUndetected}</span>
              )}
            </span>
          )}
        </label>

        <button
          type="button"
          className="flex w-full items-center justify-between text-xs text-zinc-400 hover:text-white"
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <span>{t.advanced}</span>
          <span>{advancedOpen ? "▾" : "▸"}</span>
        </button>
        {advancedOpen && (
          <MentionTextarea
            projectId={projectId}
            className="input min-h-32 w-full resize-y text-sm"
            placeholder={t.prompt}
            value={prompt}
            onChange={setPrompt}
          />
        )}

        {error && (
          <p className="rounded-md border border-red-500/40 bg-red-950/30 p-2 text-xs text-red-200">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="button" className="btn" disabled={!name.trim() || busy} onClick={submit}>
            {busy && <Loader2 size={12} className="animate-spin" />}
            {t.save}
          </button>
        </div>
      </div>
    </div>
  );
}
