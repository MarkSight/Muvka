"use client";

/**
 * 新建参考片拉片对话框（D-807）：
 * 上传参考视频、配置拉片参数（切分灵敏度、最短镜头、视觉说明开关），
 * 展示视觉模型与语音识别模型的出站去向及可用性说明。
 *
 * 数据通道：上传文件 → `/api/creation/assets/upload` 获取媒体版本 id →
 * `createBreakdown` 创建拉片并入队任务 → 跳转到报告页或触发刷新。
 * 出站透明：识别状态取 `/api/me/speech/status`，未配置时明确提示台词将标为「未识别」；
 * 视觉支持判定并在不可用时说明原因。
 */

import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import {
  type BreakdownDetail,
  type CreateBreakdownInput,
  createBreakdown,
} from "@/lib/client/referenceBreakdowns";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Upload, X } from "lucide-react";
import { useId, useState } from "react";

interface SpeechStatusResponse {
  transcription: {
    available: boolean;
    providerName?: string;
    modelName?: string;
    reason?: string;
  };
}

interface ModelDefaultsResponse {
  defaults?: {
    text?: {
      providerId: string;
      modelName: string;
      scope: string;
    } | null;
  };
}

export function BreakdownCreateDialog({
  projectId,
  isOpen,
  onClose,
  onCreated,
  visionStatus,
}: {
  projectId: string;
  isOpen: boolean;
  onClose: () => void;
  onCreated?: (breakdown: BreakdownDetail) => void;
  /** 可选注入视觉模型可用性状态，缺省时自动检查文本模型默认值 */
  visionStatus?: { available: boolean; modelName?: string };
}) {
  const { t } = useI18n();
  const titleId = useId();

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [sceneThreshold, setSceneThreshold] = useState(0.3);
  const [minShotMs, setMinShotMs] = useState(500);
  const [visionEnabled, setVisionEnabled] = useState(true);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // 语音识别状态
  const speechQ = useQuery({
    queryKey: ["speech-status"],
    queryFn: () => api<SpeechStatusResponse>("/api/me/speech/status"),
    enabled: isOpen,
  });

  // 默认模型状态（用于视觉提示）
  const modelDefaultsQ = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<ModelDefaultsResponse>("/api/me/model-defaults"),
    enabled: isOpen && !visionStatus,
  });

  const defaultTextModel =
    visionStatus?.modelName ?? modelDefaultsQ.data?.defaults?.text?.modelName;
  const isVisionAvailable = visionStatus?.available ?? Boolean(defaultTextModel);

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("file_required");
      setUploadError(null);

      // 1. 上传参考视频到项目媒体版本
      const form = new FormData();
      form.append("files", file);
      form.append("scopeKind", "project");
      form.append("projectId", projectId);

      const uploadRes = await api<{
        versions: Array<{ id?: string; error?: string; name: string }>;
      }>("/api/creation/assets/upload", {
        body: form,
      });

      const firstVersion = uploadRes.versions[0];
      if (!firstVersion || firstVersion.error || !firstVersion.id) {
        throw new Error(firstVersion?.error ?? "upload_failed");
      }

      // 2. 创建拉片
      const input: CreateBreakdownInput = {
        sourceMediaVersionId: firstVersion.id,
        title: title.trim() || file.name.replace(/\.[^/.]+$/, ""),
        params: {
          sceneThreshold,
          minShotMs,
          vision: isVisionAvailable && visionEnabled,
        },
      };

      return createBreakdown(projectId, input);
    },
    onSuccess: (res) => {
      onCreated?.(res.breakdown);
      onClose();
    },
    onError: (err: Error) => {
      setUploadError(err.message);
    },
  });

  const dialogRef = useModalDialog(isOpen, onClose);

  if (!isOpen) return null;

  const transcription = speechQ.data?.transcription;

  return (
    <dialog
      ref={dialogRef}
      className="modal-surface w-full max-w-lg rounded-xl border border-line bg-panel p-6 text-fg backdrop:bg-black/50"
      aria-labelledby={titleId}
    >
      <div className="flex items-center justify-between border-b border-line pb-4">
        <h2 id={titleId} className="text-16 font-semibold">
          {t.breakdown_new}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 text-fg-muted hover:bg-hover-panel hover:text-fg"
          aria-label={t.cancel}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-4 py-4">
        {/* 文件选择区 */}
        <div className="space-y-1.5">
          <span className="block text-12 font-medium text-fg-muted">{t.breakdown_uploadVideo}</span>
          <div className="relative flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-line bg-canvas p-4 text-center hover:border-accent">
            <Upload className="mb-2 h-6 w-6 text-fg-subtle" />
            <p className="text-13 font-medium">{file ? file.name : t.breakdown_uploadVideo}</p>
            <p className="mt-1 text-11 text-fg-subtle">{t.breakdown_uploadHint}</p>
            <input
              type="file"
              accept="video/*"
              className="absolute inset-0 cursor-pointer opacity-0"
              onChange={(e) => {
                const picked = e.target.files?.[0];
                if (picked) {
                  setFile(picked);
                  if (!title) {
                    setTitle(picked.name.replace(/\.[^/.]+$/, ""));
                  }
                }
              }}
            />
          </div>
        </div>

        {/* 标题 */}
        <div className="space-y-1.5">
          <label className="block text-12 font-medium text-fg-muted">
            {t.novelTitle}
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={file?.name ?? ""}
              maxLength={120}
              className="input mt-1.5 w-full text-13 font-normal"
            />
          </label>
        </div>

        {/* 切分灵敏度 */}
        <div className="space-y-1.5">
          <div className="flex justify-between text-12">
            <span className="font-medium text-fg-muted">{t.breakdown_sceneThreshold}</span>
            <span className="font-mono tabular-nums text-fg-subtle">
              {sceneThreshold.toFixed(2)}
            </span>
          </div>
          <input
            type="range"
            min="0.1"
            max="0.6"
            step="0.05"
            value={sceneThreshold}
            onChange={(e) => setSceneThreshold(Number(e.target.value))}
            className="w-full accent-accent"
          />
        </div>

        {/* 最短镜头 */}
        <div className="space-y-1.5">
          <label className="block text-12 font-medium text-fg-muted">
            {t.breakdown_minShot}
            <input
              type="number"
              min="200"
              max="5000"
              step="100"
              value={minShotMs}
              onChange={(e) => setMinShotMs(Number(e.target.value))}
              className="input mt-1.5 w-full text-13 font-normal"
            />
          </label>
        </div>

        {/* 视觉说明开关 */}
        <div className="space-y-2 pt-1">
          <label className="flex items-center gap-2 cursor-pointer text-13">
            <input
              type="checkbox"
              checked={visionEnabled && isVisionAvailable}
              disabled={!isVisionAvailable}
              onChange={(e) => setVisionEnabled(e.target.checked)}
              className="h-4 w-4 accent-accent"
            />
            <span className={!isVisionAvailable ? "text-fg-subtle" : ""}>
              {t.breakdown_visionToggle}
            </span>
          </label>

          {/* 视觉出站说明 */}
          {isVisionAvailable && defaultTextModel ? (
            <p className="text-11 text-fg-subtle">
              {interpolateMessage(t.breakdown_visionOutbound, {
                model: defaultTextModel,
              })}
            </p>
          ) : (
            <p className="text-11 text-fg-subtle">{t.breakdown_visionUnavailable}</p>
          )}

          {/* 语音出站说明 */}
          {transcription?.available ? (
            <p className="text-11 text-fg-subtle">
              {interpolateMessage(t.breakdown_dialogueOutbound, {
                provider: transcription.providerName ?? "Speech Provider",
              })}
            </p>
          ) : (
            <p className="text-11 text-fg-subtle">{t.breakdown_dialogueUnrecognizedNotice}</p>
          )}
        </div>

        {uploadError && (
          <p className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg">
            {uploadError}
          </p>
        )}
      </div>

      <div className="flex items-center justify-end gap-3 border-t border-line pt-4">
        <button type="button" onClick={onClose} className="button-secondary px-4 py-2 text-13">
          {t.cancel}
        </button>
        <button
          type="button"
          disabled={!file || createMutation.isPending}
          onClick={() => createMutation.mutate()}
          className="button-primary px-4 py-2 text-13 font-medium disabled:opacity-50"
        >
          {createMutation.isPending ? t.breakdown_uploading : t.breakdown_start}
        </button>
      </div>
    </dialog>
  );
}
