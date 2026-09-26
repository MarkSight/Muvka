"use client";

/**
 * 新建资产对话框：填名字（必填）、选类型、可选参考图、可选提示词，提交后关闭。
 *
 * 数据通道：有参考图时走 `POST /api/projects/[projectId]/assets/upload`（multipart，原生 `fetch` 发
 *   FormData），否则走 `POST /api/projects/[projectId]/assets`（JSON，经 `@/lib/api`）；
 *   成功后失效 `["assets", projectId]`（资产列表页 owns 这个 key），再调 `onClose`。
 * 边界：同名资产由服务端复用，不作为错误（组件不查重）；资产列表与网格的刷新逻辑不在本文件。
 * 状态：`busy` 提交中（禁用保存）、`error`（`role="alert"` 一行错误文案）、
 *   `precheck` 参考图质量预检 pass/warn/undetected 三态、`advancedOpen` 提示词折叠。
 * 响应式：宽度用 `min(480px, calc(100vw - 32px))` 保证小屏不溢出；字段网格 `sm:grid-cols-2`——
 *   Tailwind `sm`（640px）以下单列，以上两列，断点由 Tailwind 默认值提供。
 * 动画：唯一的常驻动画是提交中的旋转图标；`globals.css` 的 `prefers-reduced-motion` 块只覆盖
 *   侧栏与校验提示，未包含它。
 * 不变量：被 `apps/web/src/app/p/[projectId]/assets/visualConsistencyAssets.test.ts` 按源码文本扫描：
 *   必须保留 `useModalDialog`、§5.6 的 `min(480px, calc(100vw - 32px))` 宽度表达式与 `rounded-xl`，
 *   且源码不得出现其它圆角档。
 */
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

/**
 * 渲染对话框本体；`defaultType` 只接受 character/scene/prop，其余值按 character 处理。
 *
 * 提交入口只有一个（保存按钮）：参考图走 multipart 上传，否则走 JSON 建资产。
 * 关闭由 `onClose` 单一路径：`useModalDialog` 桥接原生 `close`/Esc 与取消按钮。
 */
export function CreateAssetDialog({
  projectId,
  defaultType,
  onClose,
}: {
  projectId: string;
  /** 打开时的预选类型，不在三选一里时按 character 处理。 */
  defaultType: string;
  /** 关闭对话框；由调用方决定是否保留表单内容（本组件不重置）。 */
  onClose: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 表单对话框的 modal 壳交给共享 owner `useModalDialog`（原生 <dialog> → 焦点陷阱/Esc/焦点还原）；
  // 这里把 `close` 事件桥回 `onClose`，让 Esc 与取消按钮走同一条路径。
  const dialogRef = useModalDialog(true, onClose);
  const simpleType =
    defaultType === "character" || defaultType === "scene" || defaultType === "prop"
      ? defaultType
      : "character";
  const [type, setType] = useState<"character" | "scene" | "prop">(simpleType);
  const [name, setName] = useState("");
  /** 选中的参考图；null = 未选，提交时走 JSON 建资产而不是上传。 */
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  /** 参考图预检结果；null = 没有图或像素读不出来，此时不显示预检行。 */
  const [precheck, setPrecheck] = useState<AssetQualityPrecheckResult | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  /** 提交失败的错误文案；null = 当前没有错误。 */
  const [error, setError] = useState<string | null>(null);
  /** 上传/创建请求进行中；期间保存按钮禁用，避免重复提交。 */
  const [busy, setBusy] = useState(false);

  /**
   * 记下参考图并跑一次质量预检（在浏览器里解码成像素后交给 `precheckAssetImage`）。
   *
   * 失败语义：解码失败、拿不到 2d context、或预检发现严重问题时都不阻止提交，
   *   只把结果放进 `precheck` 供用户参考；传 null 表示清空选择。
   */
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

  /**
   * 提交表单：名字为空或正在提交时直接返回（防重复提交）。
   *
   * 有参考图走 multipart 上传，否则走 JSON 创建；两条路都只认「HTTP 成功」，
   * 失败时把服务端 `error` 或 `upload_failed_<status>`/`create_failed` 显示在表单里，
   * 不关闭对话框（用户可改完再提交）。
   */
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
          {/* 与上传路由的 `PROMO_IMAGE_MIME_TYPES` 同集合；服务端才是权威校验，这里只减少误选。 */}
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
                  // warn 里夹带的「未能检测」只是提示，用弱化色与真实告警区分。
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
      {/* 高级区默认收起：展开才挂 MentionTextarea，收起时不增加表单高度。 */}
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
