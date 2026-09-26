"use client";

/**
 * 右栏资产检查器（首页会话式生成与项目选择 D-008/D-011/D-013/D-015, T-E06-F08-038）：
 * 展示选中版本的元数据，并提供显式归档到项目与「从私有资产移除」两个操作。
 *
 * 数据通道：父级（Shell）已加载的资产页 DTO 与 C-008 预览计划经 props 传入；组件自己不发请求、
 * 不持有业务状态，归档预览/提交与归属移除都由父级回调完成（D-012）。
 *
 * 边界：本组件不做持久化形态决策——宽屏常驻还是 overlay/drawer 归 Shell 与 `creationHome.css`；
 * AssetPicker 由 Shell 作为 `picker` 槽位注入。DTO 里没有物理路径与 provider 凭据，本组件也不渲染任何路径。
 *
 * 状态集合：`version` 为 `null` 时只有空态一条；有版本时渲染元数据、归属列表与归档区，
 * `previewPending`/`commitPending` 只改按钮的可用性与文案，`archiveError` 走 `role="alert"` 一行错误；
 * 「移除」区仅在父级传入 `onRemoveFromPrivate` 时出现，没有回调就不给假按钮。
 *
 * 响应式：组件本身没有断点分支，宽度与呈现方式全部由 `creationHome.css` 的档位规则决定。
 */

import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import type { AssetPickerItem, PickerProject } from "./assetPickerModel";
import {
  type ArchivePreviewState,
  type InspectorMembership,
  type RemoveConfirmState,
  archivePreviewCopy,
  canRequestPreview,
} from "./creationAssetInspectorModel";
import {
  formatByteLength,
  formatDimensions,
  formatDurationMs,
  formatMediaExtent,
  formatVersionDate,
} from "./mediaVersionFormat";

/** 检查器的全部输入；除 `version` 外都可省，缺哪个就少渲染哪一块。 */
export interface CreationAssetInspectorProps {
  /** 选中的版本 DTO；`null` 渲染空态。 */
  version: AssetPickerItem | null;
  /** 该版本当前所在的 scope（membership 归属）。 */
  memberships?: InspectorMembership[];
  /** 有权限归档到的项目（D-008 显式归档到项目）。 */
  availableProjects: PickerProject[];
  /** 受控的归档目标；状态归父级所有（D-012），预览计划也由父级请求。 */
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  /** 父级按「当前版本 + 当前目标」取回的 C-008 预览计划。 */
  preview: ArchivePreviewState | null;
  previewPending?: boolean;
  commitPending?: boolean;
  /** 父级报告预览或提交失败（组件照实显示错误，不假装成功）。 */
  archiveError?: boolean;
  onArchivePreview?: (versionId: string, projectId: string) => void;
  onArchiveConfirm?: (versionId: string, projectId: string) => void;
  /**
   * 两步危险操作；真正的归属移除由父级执行。
   * 不传时整个「移除」区不渲染。
   */
  onRemoveFromPrivate?: (versionId: string) => void;
  removePending?: boolean;
  /** 由 Shell 组装的资产选择器槽位（D-012）。 */
  picker?: ReactNode;
}

/**
 * 渲染检查器面板；纯展示，所有写操作经 props 回调交还父级。
 *
 * 预览计划只在「计划里的版本与目标」都和当前选择一致时才显示：父级换了版本或目标后，
 * 旧计划还留在 props 里，这里必须自己失效，否则会把上一次的归档结论显示给新选择。
 */
export function CreationAssetInspector(props: CreationAssetInspectorProps) {
  const { t } = useI18n();
  const version = props.version;
  const targetProjectId = props.selectedProjectId;

  const previewMatches =
    props.preview !== null &&
    version !== null &&
    props.preview.mediaVersionId === version.id &&
    props.preview.targetProjectId === targetProjectId;
  const previewCopy = previewMatches && props.preview ? archivePreviewCopy(props.preview) : null;
  const canPreview = canRequestPreview(version, targetProjectId);

  const dimensions = version ? formatDimensions(version.width, version.height) : null;
  const duration = version ? formatDurationMs(version.durationMs) : null;
  const extent = version
    ? formatMediaExtent({
        mediaKind: version.mediaKind,
        durationMs: version.durationMs,
        width: version.width,
        height: version.height,
      })
    : null;

  return (
    <section
      className="creation-inspector-panel"
      aria-label={t.creationInspectorHeading}
      data-asset-inspector="true"
    >
      {props.picker && <div className="creation-inspector-picker">{props.picker}</div>}

      {!version ? (
        <p className="creation-inspector-empty" data-inspector-empty="true">
          {t.creationInspectorEmpty}
        </p>
      ) : (
        <>
          {/* 元数据（D-013 来源可见）——只列技术字段，不显示路径。 */}
          <div className="creation-inspector-section" data-inspector-metadata="true">
            <p className="generation-composer-field-label">{t.creationInspectorMetadataHeading}</p>
            <dl className="creation-inspector-meta">
              <div>
                <dt>{t.creationInspectorKindLabel}</dt>
                <dd className="break-words">
                  {version.mediaType}
                  {extent ? ` · ${extent}` : ""}
                </dd>
              </div>
              {dimensions && (
                <div>
                  <dt>{t.creationInspectorDimensionsLabel}</dt>
                  <dd>{dimensions}</dd>
                </div>
              )}
              {duration && (
                <div>
                  <dt>{t.creationInspectorDurationLabel}</dt>
                  <dd>{duration}</dd>
                </div>
              )}
              {version.fps !== null && (
                <div>
                  <dt>{t.creationInspectorFpsLabel}</dt>
                  <dd>{version.fps}</dd>
                </div>
              )}
              <div>
                <dt>{t.creationInspectorByteLabel}</dt>
                <dd>{formatByteLength(version.byteLength) ?? `${version.byteLength} B`}</dd>
              </div>
              <div>
                <dt>{t.creationInspectorAudioLabel}</dt>
                <dd>
                  {version.hasAudioTrack ? t.creationInspectorAudioYes : t.creationInspectorAudioNo}
                </dd>
              </div>
              {formatVersionDate(version.createdAt) && (
                <div>
                  <dt>{t.creationInspectorCreatedLabel}</dt>
                  <dd>{formatVersionDate(version.createdAt)}</dd>
                </div>
              )}
              {version.sourceKind && (
                <div>
                  <dt>{t.creationInspectorSourceLabel}</dt>
                  <dd className="break-words">{version.sourceKind}</dd>
                </div>
              )}
            </dl>
          </div>

          {(props.memberships?.length ?? 0) > 0 && (
            <div className="creation-inspector-section" data-inspector-memberships="true">
              <p className="generation-composer-field-label">
                {t.creationInspectorMembershipsLabel}
              </p>
              <ul className="creation-inspector-memberships">
                {props.memberships?.map((membership) => (
                  <li key={`${membership.scopeKind}:${membership.label}`} className="break-words">
                    {membership.scopeKind === "private"
                      ? t.assetPickerTabPrivate
                      : t.assetPickerTabProject}
                    {": "}
                    {membership.label}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* D-008 显式归档流程，中间夹一步 C-008 预览。 */}
          <div className="creation-inspector-section" data-inspector-archive="true">
            <p className="generation-composer-field-label">{t.creationInspectorArchiveHeading}</p>
            <label className="asset-picker-project-control">
              <span className="generation-composer-field-label">
                {t.creationInspectorArchiveTargetLabel}
              </span>
              <select
                aria-label={t.creationInspectorArchiveTargetLabel}
                data-archive-target="true"
                value={targetProjectId ?? ""}
                onChange={(event) => props.onProjectChange(event.target.value || null)}
              >
                <option value="">{t.creationInspectorArchiveTargetRequired}</option>
                {props.availableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>

            {props.onArchivePreview && (
              <button
                type="button"
                className="creation-inspector-archive-preview"
                data-archive-preview="true"
                disabled={!canPreview || props.previewPending === true}
                onClick={() => {
                  if (version && targetProjectId)
                    props.onArchivePreview?.(version.id, targetProjectId);
                }}
              >
                {t.creationInspectorArchivePreviewButton}
              </button>
            )}

            {props.archiveError && (
              <p
                className="creation-inspector-archive-error break-words text-status-danger-fg"
                role="alert"
                data-archive-error="true"
              >
                {t.creationInspectorArchiveFailed}
              </p>
            )}

            {previewCopy && props.preview && (
              <div
                className="creation-inspector-archive-plan"
                data-archive-plan={previewCopy.status}
              >
                <p className="break-words">
                  {previewCopy.status === "new"
                    ? t.creationInspectorArchiveNewMembership
                    : t.creationInspectorArchiveExisting}
                </p>
                {previewCopy.noByteCopy && (
                  <p className="break-words">{t.creationInspectorArchiveNoByteCopy}</p>
                )}
                {previewCopy.lineageCount !== null && previewCopy.lineageCount > 0 && (
                  <p className="break-words">
                    {interpolateMessage(t.creationInspectorArchiveLineage, {
                      count: String(previewCopy.lineageCount),
                    })}
                  </p>
                )}
                {previewCopy.status === "new" && props.onArchiveConfirm && (
                  <button
                    type="button"
                    className="creation-inspector-archive-confirm"
                    data-archive-confirm="true"
                    disabled={props.commitPending === true}
                    onClick={() => {
                      if (version && targetProjectId)
                        props.onArchiveConfirm?.(version.id, targetProjectId);
                    }}
                  >
                    {props.commitPending === true
                      ? t.creationInspectorArchivePending
                      : t.creationInspectorArchiveConfirm}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* D-015/D-008 危险操作：两步确认，且必须由父级传入回调才渲染。
              按版本 id 做 key，换一个版本查看时上膛状态自动重置。 */}
          {props.onRemoveFromPrivate && version && (
            <InspectorDangerSection
              key={version.id}
              versionId={version.id}
              removePending={props.removePending === true}
              onRemove={props.onRemoveFromPrivate}
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * 检查器底部的危险操作区：上膛状态是本组件的局部状态，确认与取消都在这里消费。
 *
 * 确认键按下时先复位再调用 `onRemove`：真正的移除由父级执行，等待结果期间按钮由
 * `removePending` 置灰，不保持在「已确认」的样子上。
 */
function InspectorDangerSection({
  versionId,
  removePending,
  onRemove,
}: {
  versionId: string;
  removePending: boolean;
  onRemove: (versionId: string) => void;
}) {
  const { t } = useI18n();
  const [removeState, setRemoveState] = useState<RemoveConfirmState>("idle");
  return (
    <div
      className="creation-inspector-section creation-inspector-danger"
      data-inspector-danger="true"
    >
      <p className="creation-inspector-note break-words">{t.creationInspectorRemoveHint}</p>
      {removeState === "idle" ? (
        <button
          type="button"
          className="creation-inspector-remove"
          data-remove-step="arm"
          onClick={() => setRemoveState("armed")}
        >
          <Trash2 size={13} aria-hidden="true" />
          {t.creationInspectorRemovePrivate}
        </button>
      ) : (
        <span className="creation-inspector-remove-confirm">
          <button
            type="button"
            className="creation-inspector-remove"
            data-remove-step="confirm"
            disabled={removePending}
            onClick={() => {
              setRemoveState("idle");
              onRemove(versionId);
            }}
          >
            {t.creationInspectorRemoveConfirm}
          </button>
          <button
            type="button"
            className="creation-inspector-remove-cancel"
            data-remove-step="cancel"
            onClick={() => setRemoveState("idle")}
          >
            {t.creationInspectorRemoveCancel}
          </button>
        </span>
      )}
    </div>
  );
}
