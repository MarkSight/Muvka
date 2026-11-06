"use client";

/**
 * 项目内术语替换对话框（D-618）：「替换」「历史」两个标签页，项目级单例，由命令面板与小说页 / 剧本页工具栏打开。
 *
 * 数据通道：查找 / 替换词与选项 → `POST /text-replacements/preview`（只读搜索）→ 结果列表勾选 →
 * 确认框 → `POST /text-replacements`（`confirmDestructive: true`）→ 成功提示与下游影响列表；历史标签页见
 * `TermReplaceHistory`。选择状态的纯函数在 `lib/termReplaceSelection.ts`。
 * 不变量：提交体用「搜索时的快照」（查找词、替换词、选项与结果里的 `sourceHash`），不读输入框里之后又改过的值——
 * 否则勾选的匹配下标会对不上；内容在搜索之后被改过由服务端以 `replace_source_changed` 拒绝，界面给
 * 「重新搜索」，不静默重试。
 * 状态集合：空闲、搜索中、结果、无结果、失败（诊断码白话）、提交中、成功（含下游影响）、内容已变化。
 * 响应式：宽度 `min(600px, 100vw - 32px)`，< 768px 全屏抽屉；Enter 搜索、Esc 关闭。动画：无。
 * 打开入口：本模块导出 `requestOpenTermReplace`，调用方不必共享状态，布局里的挂载点监听同名窗口事件。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { TermReplaceHistory } from "@/components/textReplace/TermReplaceHistory";
import { TermReplaceResults } from "@/components/textReplace/TermReplaceResults";
import { useModalDialog } from "@/components/useModalDialog";
import { requestJson } from "@/lib/api";
import { diagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { DownstreamImpact } from "@/lib/server/dataObjects/projectTextReplace";
import type { TextGroup, TextSearchItem } from "@/lib/server/projectTextSearch";
import {
  GROUP_ORDER,
  type TermSelection,
  buildSelections,
  countSelection,
  downstreamPagePath,
  selectAll,
  wholeWordAllowed,
} from "@/lib/termReplaceSelection";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

/** 打开对话框的窗口事件名：命令面板与页面工具栏发它，项目布局里的挂载点收它。 */
export const OPEN_TERM_REPLACE_EVENT = "muvka:open-term-replace";

/** 请求打开项目级术语替换对话框。 */
export function requestOpenTermReplace(): void {
  window.dispatchEvent(new CustomEvent(OPEN_TERM_REPLACE_EVENT));
}

interface SearchResponse {
  items: TextSearchItem[];
  totals: { objects: number; matches: number };
}

/** 一次搜索的快照：提交替换时用它，不读输入框当前值。 */
interface Snapshot {
  find: string;
  replace: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

interface Outcome {
  objects: number;
  matches: number;
  downstream: DownstreamImpact[];
}

type Tab = "replace" | "history";

export interface ProjectTermReplaceDialogProps {
  projectId: string;
  open: boolean;
  onClose: () => void;
}

export function ProjectTermReplaceDialog({
  projectId,
  open,
  onClose,
}: ProjectTermReplaceDialogProps) {
  const { t } = useI18n();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const dialogRef = useModalDialog(open, onClose);
  const base = `/api/projects/${encodeURIComponent(projectId)}/text-replacements`;
  const [tab, setTab] = useState<Tab>("replace");
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(true);
  const [wholeWord, setWholeWord] = useState(false);
  const [groups, setGroups] = useState<readonly TextGroup[]>([]);
  const [searching, setSearching] = useState(false);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<{ response: SearchResponse; snapshot: Snapshot } | null>(
    null,
  );
  const [selection, setSelection] = useState<TermSelection>({});
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [sourceChanged, setSourceChanged] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const wholeWordDisabled = !wholeWordAllowed(find);
  const counts = result ? countSelection(selection, result.response.items) : null;

  async function runSearch(snapshot: Snapshot) {
    setSearching(true);
    setErrorCode(null);
    setSourceChanged(false);
    setOutcome(null);
    const response = await requestJson<SearchResponse, { error?: string }>(`${base}/preview`, {
      json: {
        find: snapshot.find,
        replace: snapshot.replace,
        options: {
          caseSensitive: snapshot.caseSensitive,
          wholeWord: snapshot.wholeWord,
          ...(groups.length > 0 ? { groups: [...groups] } : {}),
        },
      },
    });
    setSearching(false);
    if (response.ok) {
      setResult({ response: response.data, snapshot });
      setSelection(selectAll(response.data.items));
    } else {
      setResult(null);
      setSelection({});
      setErrorCode(response.failure.body?.error ?? "unknown");
    }
  }

  function currentSnapshot(): Snapshot {
    return { find, replace, caseSensitive, wholeWord: wholeWordDisabled ? false : wholeWord };
  }

  function onSearch() {
    if (!find || searching || applying) return;
    void runSearch(currentSnapshot());
  }

  async function onApply() {
    if (!result || !counts || counts.matches === 0 || applying) return;
    const accepted = await confirm({
      title: t.termReplaceConfirmTitle,
      message: interpolateMessage(t.termReplaceConfirmBody, { objects: counts.objects }),
      confirmLabel: t.termReplaceConfirmAction,
    });
    if (!accepted) return;
    const { snapshot } = result;
    setApplying(true);
    setErrorCode(null);
    setSourceChanged(false);
    const response = await requestJson<{ batchId: string } & Outcome, { error?: string }>(base, {
      json: {
        find: snapshot.find,
        replace: snapshot.replace,
        options: { caseSensitive: snapshot.caseSensitive, wholeWord: snapshot.wholeWord },
        selections: buildSelections(selection, result.response.items),
        confirmDestructive: true,
      },
    });
    setApplying(false);
    if (response.ok) {
      setOutcome({
        objects: response.data.objects,
        matches: response.data.matches,
        downstream: response.data.downstream,
      });
      setResult(null);
      setSelection({});
      return;
    }
    const code = response.failure.body?.error ?? "unknown";
    if (code === "replace_source_changed") setSourceChanged(true);
    else setErrorCode(code);
  }

  function toggleGroupFilter(group: TextGroup) {
    setGroups((current) =>
      current.includes(group) ? current.filter((entry) => entry !== group) : [...current, group],
    );
  }

  /** 动态键（下游状态、分组名）取词：字典缺键时回退给定文本。 */
  const text = (key: string, fallback = "") => (t as Record<string, string>)[key] ?? fallback;
  const downstreamByStatus = new Map<string, DownstreamImpact[]>();
  for (const impact of outcome?.downstream ?? []) {
    downstreamByStatus.set(impact.status, [
      ...(downstreamByStatus.get(impact.status) ?? []),
      impact,
    ]);
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.termReplaceTitle}
      className="relative z-10 m-auto flex max-h-[88dvh] w-full flex-col gap-4 overflow-hidden rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)] max-md:m-0 max-md:h-dvh max-md:max-h-none max-md:max-w-none max-md:rounded-none"
      style={{ maxWidth: "min(600px, calc(100vw - 32px))" }}
    >
      <h2 className="text-18 font-medium text-fg-heading">{t.termReplaceTitle}</h2>
      <div role="tablist" className="flex items-center gap-1">
        {(["replace", "history"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`tab ${tab === id ? "tab-active" : ""}`}
            onClick={() => setTab(id)}
          >
            {id === "replace" ? t.termReplaceTabReplace : t.termReplaceHistory}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {tab === "history" ? (
          <TermReplaceHistory projectId={projectId} />
        ) : (
          <>
            <div className="space-y-2">
              <input
                className="input"
                aria-label={t.termReplaceFind}
                placeholder={t.termReplaceFind}
                value={find}
                onChange={(event) => setFind(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) onSearch();
                }}
              />
              <input
                className="input"
                aria-label={t.termReplaceWith}
                placeholder={t.termReplaceWith}
                value={replace}
                onChange={(event) => setReplace(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) onSearch();
                }}
              />
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-13 text-fg">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={caseSensitive}
                    onChange={(event) => setCaseSensitive(event.target.checked)}
                  />
                  {t.termReplaceCaseSensitive}
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={wholeWordDisabled ? false : wholeWord}
                    disabled={wholeWordDisabled}
                    onChange={(event) => setWholeWord(event.target.checked)}
                  />
                  {t.termReplaceWholeWord}
                </label>
              </div>
              {wholeWordDisabled ? (
                <p className="text-12 text-fg-subtle">{t.termReplaceWholeWordCjk}</p>
              ) : null}
              <fieldset className="space-y-1">
                <legend className="text-11 uppercase tracking-wider text-fg-subtle">
                  {t.termReplaceGroupsLabel}
                </legend>
                <div className="flex flex-wrap gap-1">
                  {GROUP_ORDER.map((group) => (
                    <button
                      key={group}
                      type="button"
                      aria-pressed={groups.includes(group)}
                      className={`chip ${groups.includes(group) ? "bg-accent-soft text-accent-fg" : "bg-chip text-fg-muted"}`}
                      onClick={() => toggleGroupFilter(group)}
                    >
                      {text(`termReplaceGroup_${group}`, group)}
                    </button>
                  ))}
                </div>
              </fieldset>
              <div className="flex justify-end">
                <button
                  type="button"
                  className={`btn ${result ? "btn-secondary" : ""}`}
                  disabled={!find || searching || applying}
                  onClick={onSearch}
                >
                  {searching ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      {t.termReplaceSearching}
                    </>
                  ) : (
                    t.termReplaceSearch
                  )}
                </button>
              </div>
            </div>

            {errorCode ? (
              <p role="alert" className="text-13 text-status-danger-fg">
                {diagnosticCodeText(errorCode, t)}
              </p>
            ) : null}
            {sourceChanged ? (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-13">
                <span className="text-status-warning-fg">{t.termReplaceSourceChanged}</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!result || searching}
                  onClick={() => result && void runSearch(result.snapshot)}
                >
                  {t.termReplaceSearchAgain}
                </button>
              </div>
            ) : null}

            {outcome ? (
              <output className="block space-y-2">
                <p className="text-13 text-status-success-fg">
                  {interpolateMessage(t.termReplaceSuccess, {
                    matches: outcome.matches,
                    objects: outcome.objects,
                  })}
                </p>
                {outcome.downstream.length > 0 ? (
                  <div className="space-y-1">
                    <h3 className="text-13 font-medium text-fg-heading">
                      {t.termReplaceDownstreamTitle}
                    </h3>
                    {[...downstreamByStatus.entries()].map(([status, list]) => (
                      <section
                        key={status}
                        aria-label={text(`termReplaceDownstream_${status}`, status)}
                      >
                        <p className="text-11 uppercase tracking-wider text-fg-subtle">
                          {text(`termReplaceDownstream_${status}`, status)}
                        </p>
                        <ul className="space-y-0.5">
                          {list.map((impact) => (
                            <li key={`${impact.objectKind}:${impact.objectId}`}>
                              <Link
                                href={`/p/${encodeURIComponent(projectId)}/${downstreamPagePath(status)}`}
                                className="text-13 text-fg-heading underline"
                              >
                                {impact.objectLabel}
                              </Link>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                  </div>
                ) : null}
              </output>
            ) : null}

            {result ? (
              result.response.items.length === 0 ? (
                <p className="text-13 text-fg-subtle">{t.termReplaceNoResults}</p>
              ) : (
                <div className="space-y-3">
                  <p className="text-13 text-fg-muted">
                    {interpolateMessage(t.termReplaceSummary, {
                      matches: result.response.totals.matches,
                      objects: result.response.totals.objects,
                    })}
                  </p>
                  <TermReplaceResults
                    projectId={projectId}
                    items={result.response.items}
                    find={result.snapshot.find}
                    replace={result.snapshot.replace}
                    selection={selection}
                    onChange={setSelection}
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      className="btn"
                      disabled={!counts || counts.matches === 0 || applying}
                      onClick={() => void onApply()}
                    >
                      {applying
                        ? t.termReplaceApplying
                        : interpolateMessage(t.termReplaceApply, { matches: counts?.matches ?? 0 })}
                    </button>
                  </div>
                </div>
              )
            ) : null}
          </>
        )}
      </div>

      <div className="flex justify-end">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.close}
        </button>
      </div>
      {confirmDialog}
    </dialog>
  );
}
