"use client";

/**
 * 资产选择器的 UI owner（首页会话式生成与项目选择 D-008/D-014/C-007, T-E06-F06-036）：
 * 四个页签（上传 / 本次会话 / 私人资产 / 项目资产）共用一套 props 驱动的卡网格。
 *
 * 资产选择器：在一个 props 驱动的卡片网格上提供两个页签（私有资产 / 项目资产）。
 *
 * 2026-09-25 调整：上传与本会话两个页签已移除——上传在输入框的 chips 里，本会话产物在时间线里。
 * 数据通道：Shell 的 react-query 取数并持有全部状态 → 本组件；`items`、当前页签、项目页签的目标项目、
 * 已加参考的身份键都靠 props 传入，「加为参考」只上报 `(asset, role)`。
 * 边界：不发请求、不持有选择状态（D-012）；卡片只局部持有两步移除确认状态。
 * 状态集合：locked（项目页签未选项目）/ empty（加载中显示加载文案）/ 列表 / hasMore（「加载更多」按钮）。
 * 项目页签必须先选有权项目，未选时下拉禁用并给提示；卡片显示种类 / 时长或尺寸 / 音轨徽标 / 版本日期 /
 * 来源，角色下拉默认按资产种类推断（图片→`reference_image`、视频→`reference_video`、音频→`reference_audio`），
 * 六个角色都可选。
 * 响应式：样式在 `creationHome.css` 的 ≤640 与 ≥768 两个断点块里，组件内无断点分支；网格两行、横向
 * 滚动落在自身容器内（D-011）。可点目标都是真按钮/输入并带 i18n 可访问名（D-010）。动画：无。
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole } from "@markartland/shared";
import { Film, Image as ImageIcon, Music, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  type AssetPickerItem,
  type AssetPickerTab,
  type PickerProject,
  inferReferenceRole,
} from "./assetPickerModel";
import { formatMediaExtent, formatVersionDate } from "./mediaVersionFormat";

/** 页签的展示顺序（与 D-014 列出的顺序一致）。 */
const ASSET_TABS: readonly AssetPickerTab[] = ["private", "project"];

/** 页签的 i18n 名称。 */
function tabLabel(t: Dict, tab: AssetPickerTab): string {
  switch (tab) {
    case "private":
      return t.assetPickerTabPrivate;
    case "project":
      return t.assetPickerTabProject;
  }
}

/** 卡片的种类图标；只按种类给字形（视频 Film / 音频 Music / 其余图片），忽略未知种类之外的差异。 */
function KindIcon({ mediaKind }: { mediaKind: string }) {
  if (mediaKind === "video") return <Film size={18} aria-hidden="true" />;
  if (mediaKind === "audio") return <Music size={18} aria-hidden="true" />;
  return <ImageIcon size={18} aria-hidden="true" />;
}

/** 选择器的渲染入参；取数、分页状态与选择状态都在父级，这里只报告用户动作。 */
export interface AssetPickerProps {
  /** 当前页签；由父级持有，因为取数按它做 key。 */
  tab: AssetPickerTab;
  onTabChange: (tab: AssetPickerTab) => void;
  /** 当前页签已加载的条目（父级合并后的游标分页，C-007）。 */
  items: AssetPickerItem[];
  loading?: boolean;
  hasMore?: boolean;
  loadMorePending?: boolean;
  onLoadMore?: () => void;
  /** 项目页签可选的、用户有权限的项目（D-014 先选有权项目）。 */
  availableProjects: PickerProject[];
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  /** 已加入草稿的参考身份键。 */
  selectedKeys?: ReadonlySet<string>;
  /** 上报选中的资产与角色；去重追加由父级执行。 */
  onAddToReferences: (asset: AssetPickerItem, role: GenerationInputRole) => void;
  /** 私有页签的移除操作；项目页签不会渲染此操作。 */
  onRemoveFromPrivate?: (mediaVersionId: string) => void;
  removePendingId?: string | null;
}

function PrivateAssetRemovalControl({
  mediaVersionId,
  pendingId,
  onRemove,
}: {
  mediaVersionId: string;
  pendingId: string | null;
  onRemove: (mediaVersionId: string) => void;
}) {
  const { t } = useI18n();
  const [armed, setArmed] = useState(false);
  const pending = pendingId === mediaVersionId;
  const locked = pendingId !== null;

  return (
    <span className="asset-picker-remove-controls">
      {armed ? (
        <>
          <button
            type="button"
            className="asset-picker-remove-confirm"
            data-remove-step="confirm"
            disabled={locked}
            onClick={() => {
              setArmed(false);
              onRemove(mediaVersionId);
            }}
          >
            {t.creationInspectorRemoveConfirm}
          </button>
          <button
            type="button"
            className="asset-picker-remove-cancel"
            data-remove-step="cancel"
            disabled={locked}
            onClick={() => setArmed(false)}
          >
            {t.creationInspectorRemoveCancel}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="asset-picker-remove-button"
          aria-label={t.creationInspectorRemovePrivate}
          title={t.creationInspectorRemoveHint}
          data-remove-private={mediaVersionId}
          disabled={locked}
          onClick={() => setArmed(true)}
        >
          <Trash2 size={14} aria-hidden="true" />
          <span>{t.assetPickerRemovePrivateAction}</span>
        </button>
      )}
      {pending && (
        <span className="asset-picker-remove-status" role="status">
          {t.assetPickerRemovePending}
        </span>
      )}
    </span>
  );
}

/** 渲染页签、上传/项目选择、卡片网格与「加载更多」；页签锁定与空态都在这里一次性判定。 */
export function AssetPicker(props: AssetPickerProps) {
  const { t } = useI18n();
  // 两个页签各有必填上下文：项目页签要先选有权项目，会话页签要有当前会话。
  const projectTabLocked = props.tab === "project" && !props.selectedProjectId;

  return (
    <section className="asset-picker" aria-label={t.assetPickerHeading} data-asset-picker="true">
      {/* D-014：两个页签是真按钮，用 `aria-pressed` 表达当前页签（a11y），不用 tablist。 */}
      <fieldset className="asset-picker-tabs">
        <legend className="sr-only">{t.assetPickerHeading}</legend>
        <div className="flex gap-1">
          {ASSET_TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              className="asset-picker-tab"
              data-asset-tab={tab}
              aria-pressed={props.tab === tab}
              onClick={() => props.onTabChange(tab)}
            >
              {tabLabel(t, tab)}
            </button>
          ))}
        </div>
      </fieldset>

      {props.tab === "project" && (
        <div className="asset-picker-project-control">
          <span className="generation-composer-field-label">{t.assetPickerProjectLabel}</span>
          {props.availableProjects.length === 0 ? (
            <span className="asset-picker-note break-words">{t.assetPickerProjectEmpty}</span>
          ) : (
            // 2026-09-24：改成真项目 chip——旧的 <select> 把「请选择一个项目」的说明也渲染成了可选项。
            <div
              className="asset-picker-projects"
              role="radiogroup"
              aria-label={t.assetPickerProjectLabel}
            >
              {props.availableProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: project chips are buttons in a named radiogroup.
                  role="radio"
                  aria-checked={props.selectedProjectId === project.id}
                  className="asset-picker-project"
                  onClick={() => props.onProjectChange(project.id)}
                >
                  <span className="break-words">{project.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {projectTabLocked ? (
        <p className="asset-picker-note break-words" data-picker-locked="true">
          {t.assetPickerProjectRequired}
        </p>
      ) : (
        <>
          {props.items.length === 0 ? (
            <p className="asset-picker-empty" data-picker-empty="true">
              {props.loading === true ? t.assetPickerLoading : t.assetPickerEmpty}
            </p>
          ) : (
            /* D-011：两行铺满后由这块容器横向滚动，页面本身不横向溢出。 */
            <ul className="asset-picker-grid" data-asset-grid="true">
              {props.items.map((asset) => {
                // 角色由资产种类推断（图片 → 参考图等）；卡片不提供角色选择器。
                const inferredRole = inferReferenceRole(asset.mediaKind);
                const extent = formatMediaExtent(asset);
                // 身份键是 `版本:角色`，所以只按版本前缀判断「已经加过」，不关心加成了什么角色。
                const alreadyAdded = [...(props.selectedKeys ?? [])].some((key) =>
                  key.startsWith(`${asset.id}:`),
                );
                return (
                  <li
                    key={asset.id}
                    className="asset-picker-card"
                    data-asset-kind={asset.mediaKind}
                    data-asset-id={asset.id}
                  >
                    <span className="asset-picker-card-head">
                      {asset.mediaKind === "image" ? (
                        <img
                          className="asset-picker-thumb"
                          src={mediaVersionUrl(asset.id)}
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <KindIcon mediaKind={asset.mediaKind} />
                      )}
                      {asset.hasAudioTrack && (
                        <span
                          className="asset-picker-badge"
                          role="img"
                          aria-label={t.assetPickerAudioBadge}
                        >
                          {t.assetPickerAudioBadge}
                        </span>
                      )}
                    </span>
                    <span className="asset-picker-card-meta-row">
                      <span className="asset-picker-card-meta break-words">
                        {/* `formatMediaExtent` 缺数据时返回 null，这里退到种类名而不是显示 "null"。 */}
                        {extent ?? asset.mediaKind}
                        {formatVersionDate(asset.createdAt)
                          ? ` · ${formatVersionDate(asset.createdAt)}`
                          : ""}
                      </span>
                      {props.tab === "private" && props.onRemoveFromPrivate && (
                        <PrivateAssetRemovalControl
                          mediaVersionId={asset.id}
                          pendingId={props.removePendingId ?? null}
                          onRemove={props.onRemoveFromPrivate}
                        />
                      )}
                    </span>
                    <button
                      type="button"
                      className="asset-picker-add"
                      data-add-reference={asset.id}
                      disabled={alreadyAdded}
                      onClick={() => props.onAddToReferences(asset, inferredRole)}
                    >
                      <Plus size={13} aria-hidden="true" />
                      {t.assetPickerAddReference}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {props.hasMore && (
            <button
              type="button"
              className="asset-picker-load-more"
              data-load-more="true"
              disabled={props.loadMorePending === true}
              onClick={props.onLoadMore}
            >
              {t.assetPickerLoadMore}
            </button>
          )}
        </>
      )}
    </section>
  );
}
