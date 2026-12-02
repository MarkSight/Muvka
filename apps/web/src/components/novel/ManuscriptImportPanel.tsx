"use client";

/**
 * 书稿导入面板（D-606）：小说页「导入已有」分支的输入、预览请求与确认提交。
 *
 * 数据通道：选文件 / 粘贴 → `POST /novel/import-preview`（multipart 或 JSON，只读）→ 预览响应建草稿 →
 * `ManuscriptImportPreview` 编辑 → `POST /novel`（`mode: "import"` + `chapters[]`，D-605）→ `onImported`。
 * 边界：只有确认那一步写库；预览请求可随时取消（中止 fetch）；低置信编码选定后以 `encoding` 重新请求预览，
 * 重新请求沿用同一个文件对象，不要求用户再选一次。
 * 超限：文件超过 `DOCUMENT_MAX_BYTES` 在客户端直接提示，不上传。
 */
import { ManuscriptImportPreview } from "@/components/novel/ManuscriptImportPreview";
import { api } from "@/lib/api";
import { diagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ManuscriptDraft,
  createDraft,
  defaultNovelTitle,
  toImportChapters,
} from "@/lib/manuscriptImportDraft";
import {
  DOCUMENT_MAX_BYTES,
  type DocumentTextEncoding,
  type ManuscriptImportPreview as PreviewResponse,
} from "@muvka/shared";
import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

export interface ManuscriptImportPanelProps {
  projectId: string;
  /** 导入成功后回调，父组件据此刷新小说查询。 */
  onImported: () => void;
}

/** 一次预览的结果：响应、草稿与小说标题输入。 */
interface PreviewState {
  preview: PreviewResponse;
  draft: ManuscriptDraft;
  title: string;
  /** 低置信编码是否已由用户选定（选定即重新请求过）。 */
  encodingConfirmed: boolean;
}

const MIB = 1024 * 1024;

export function ManuscriptImportPanel({ projectId, onImported }: ManuscriptImportPanelProps) {
  const { t } = useI18n();
  const fileInput = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** 最近一次上传的文件，供换编码重新请求。 */
  const lastFile = useRef<File | null>(null);
  const [pasted, setPasted] = useState("");
  const [dragging, setDragging] = useState(false);
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [state, setState] = useState<PreviewState | null>(null);

  const errorFrom = (error: unknown) =>
    diagnosticCodeText(error instanceof Error ? error.message : "", t);

  /** 请求预览；`file` 为空时按粘贴文本请求。 */
  async function requestPreview(file: File | null, encoding?: DocumentTextEncoding) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setReading(true);
    setErrorText(null);
    try {
      const init: RequestInit & { json?: unknown } = { method: "POST", signal: controller.signal };
      if (file) {
        const form = new FormData();
        form.set("file", file);
        if (encoding) form.set("encoding", encoding);
        init.body = form;
      } else {
        init.json = { text: pasted };
      }
      const preview = await api<PreviewResponse>(
        `/api/projects/${projectId}/novel/import-preview`,
        init,
      );
      setState((previous) => ({
        preview,
        draft: createDraft(preview),
        title: previous?.title.trim() ? previous.title : defaultNovelTitle(preview),
        encodingConfirmed: encoding !== undefined,
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      setErrorText(errorFrom(error));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setReading(false);
      }
    }
  }

  function pickFile(file: File | undefined) {
    if (!file) return;
    if (file.size > DOCUMENT_MAX_BYTES) {
      setErrorText(
        interpolateMessage(t.manuscriptTooLarge, {
          name: file.name,
          limitMb: DOCUMENT_MAX_BYTES / MIB,
        }),
      );
      return;
    }
    lastFile.current = file;
    void requestPreview(file);
  }

  function cancelReading() {
    abortRef.current?.abort();
    abortRef.current = null;
    setReading(false);
  }

  function reset() {
    cancelReading();
    lastFile.current = null;
    setState(null);
    setErrorText(null);
  }

  async function confirm() {
    if (!state) return;
    setImporting(true);
    setErrorText(null);
    try {
      await api(`/api/projects/${projectId}/novel`, {
        method: "POST",
        json: {
          mode: "import",
          title: state.title.trim(),
          ...(state.preview.metadata.author ? { author: state.preview.metadata.author } : {}),
          chapters: toImportChapters(state.draft),
        },
      });
      onImported();
    } catch (error) {
      setErrorText(errorFrom(error));
    } finally {
      setImporting(false);
    }
  }

  if (state) {
    return (
      <ManuscriptImportPreview
        preview={state.preview}
        draft={state.draft}
        onDraftChange={(draft) => setState({ ...state, draft })}
        title={state.title}
        onTitleChange={(title) => setState({ ...state, title })}
        encodingConfirmed={state.encodingConfirmed}
        onChooseEncoding={(encoding) => {
          if (lastFile.current) void requestPreview(lastFile.current, encoding);
        }}
        onConfirm={() => void confirm()}
        onReset={reset}
        pending={importing || reading}
        errorText={errorText}
      />
    );
  }

  return (
    <div className="panel novel-import-sources p-4" data-testid="manuscript-import-panel">
      <section
        aria-label={t.manuscriptDropHint}
        className={`flex flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-center ${
          dragging ? "border-accent bg-accent-soft" : "border-line bg-surface"
        }`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          pickFile(event.dataTransfer.files[0]);
        }}
      >
        <p className="text-14 text-fg">{t.manuscriptDropHint}</p>
        <p className="text-12 text-fg-muted">
          {interpolateMessage(t.manuscriptFormats, { limitMb: DOCUMENT_MAX_BYTES / MIB })}
        </p>
        <input
          ref={fileInput}
          type="file"
          className="sr-only"
          data-testid="manuscript-file-input"
          accept=".txt,.md,.markdown,.docx,.epub,.pdf"
          onChange={(event) => {
            pickFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <button
          type="button"
          className="btn btn-secondary"
          disabled={reading}
          onClick={() => fileInput.current?.click()}
        >
          {t.manuscriptChooseFile}
        </button>
      </section>

      <label className="novel-import-paste block text-12 text-fg-muted">
        {t.manuscriptOrPaste}
        <textarea
          className="input mt-1 h-40 font-mono text-12"
          placeholder={t.pasteNovel}
          value={pasted}
          onChange={(event) => setPasted(event.target.value)}
        />
      </label>

      {reading ? (
        <output className="flex items-center gap-2 text-14 text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          <span>{t.manuscriptReading}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={cancelReading}>
            {t.cancel}
          </button>
        </output>
      ) : (
        <button
          type="button"
          className="btn btn-primary"
          disabled={pasted.trim() === ""}
          onClick={() => {
            lastFile.current = null;
            void requestPreview(null);
          }}
        >
          {t.manuscriptPreviewAction}
        </button>
      )}

      {errorText && (
        <p
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg"
          role="alert"
        >
          {errorText}
        </p>
      )}
    </div>
  );
}
