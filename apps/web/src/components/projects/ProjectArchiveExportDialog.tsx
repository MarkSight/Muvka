"use client";

import { api } from "@/lib/api";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { X } from "lucide-react";
/**
 * 项目包导出预览与下载弹窗（D-1110、D-1113）：
 * 1. 打开时调用 GET /api/projects/[projectId]/archive/preview 获取包行数、媒体数、体积与缺失文件数；
 * 2. 若体积或条目数超过上限（overLimit），禁用下载按钮并展示 archiveTooLarge 说明；
 * 3. 确认后以浏览器下载导航到 GET /api/projects/[projectId]/archive。
 */
import { useEffect, useRef, useState } from "react";
import { useModalDialog } from "../useModalDialog";

export interface ProjectArchiveExportDialogProps {
  project: { id: string; name: string } | null;
  open: boolean;
  onClose: () => void;
}

interface ExportPreview {
  tables: number;
  media: { count: number; bytes: number; missing: number };
  chunks: number;
  limits: { maxBytes: number; maxEntries: number };
  overLimit: boolean;
}

/** 格式化字节数，保持与项目列表一致（1024 进制）。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function ProjectArchiveExportDialog({
  project,
  open,
  onClose,
}: ProjectArchiveExportDialogProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalDialog(open && Boolean(project), onClose, cancelRef);

  useEffect(() => {
    if (!open || !project) {
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);

    api<ExportPreview>(`/api/projects/${project.id}/archive/preview`)
      .then((data) => {
        if (!active) return;
        setPreview(data);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : t.uiTaskFailure);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [open, project, t]);

  if (!open || !project) return null;

  const handleDownload = () => {
    if (!project || loading || preview?.overLimit) return;
    const downloadUrl = `/api/projects/${project.id}/archive`;
    const link = document.createElement("a");
    link.href = downloadUrl;
    link.setAttribute("download", "");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      className="fixed inset-0 z-50 !m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-[var(--mal-overlay-modal)] p-4 backdrop:bg-transparent"
    >
      <div className="w-full max-w-md space-y-4 rounded-xl border border-line bg-panel p-5 shadow-modal">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-16 font-medium text-fg-heading">{t.projectExportTitle}</h2>
            <p className="mt-1 text-13 text-fg-muted">{project.name}</p>
          </div>
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-fg-subtle hover:bg-hover hover:text-fg-heading"
            onClick={onClose}
            aria-label={t.cancel}
          >
            <X size={15} />
          </button>
        </div>

        {loading ? (
          <div className="py-6 text-center text-13 text-fg-muted">{t.loading}</div>
        ) : error ? (
          <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-12 text-status-danger-fg">
            {error}
          </div>
        ) : preview ? (
          <div className="space-y-3">
            <div className="rounded-lg border border-line bg-card p-3 text-13 text-fg">
              {interpolateMessage(t.projectExportSummary, {
                tables: preview.tables,
                media: preview.media.count,
                size: formatBytes(preview.media.bytes),
              })}
            </div>

            {preview.media.missing > 0 && (
              <p className="text-12 text-status-warning-fg">
                {interpolateMessage(t.projectExportMissing, {
                  count: preview.media.missing,
                })}
              </p>
            )}

            {preview.overLimit && (
              <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-12 text-status-danger-fg">
                {interpolateMessage(t.archiveTooLarge, {
                  limit: formatBytes(preview.limits.maxBytes),
                })}
              </div>
            )}
          </div>
        ) : null}

        <div className="flex justify-end gap-2 pt-2">
          <button ref={cancelRef} type="button" className="btn-ghost text-13" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn text-13"
            disabled={loading || Boolean(error) || Boolean(preview?.overLimit)}
            onClick={handleDownload}
          >
            {t.projectExportDownload}
          </button>
        </div>
      </div>
    </dialog>
  );
}
