"use client";

/**
 * 参考媒体舞台（首页生成卡重设计 2026-09-24）：按当前创作路线把参考渲染成可视化槽位/缩略图池，
 * 而不是一行文字列表。
 *
 * 数据通道：`props.inputs`（composer 持有的 `recipe.inputs`）与 `props.plan`（`referenceSlotPlan`
 * 的产物）→ 本组件；上传、移除、重排都只报告给父级，父级改 recipe。
 * 边界：不做角色重映射、不去重、不发请求。上传 transport 由父级注入——`onPick` 缺失时槽位与「+」块
 * 渲染成禁用状态，不假装能选文件。
 * 状态集合：空槽位 / 已填槽位 / 冲突描边（`conflictKeys`）/ 孤儿（`data-orphan`，见下）/ 上传中
 * （`uploadPending` 时禁用所有选择入口）。
 * 上限与后果：池容量取 `plan.pool.max`，即能力投影里 `maxMixedInputs` 与各 `reference_*` 角色 `max`
 * 的较小值；满池后「+」块消失，用户只能先移除。媒体体积与单次文件数上限不在这里，由
 * `POST /api/creation/assets/upload` 判定（视频 500 MiB、图片/音频 50 MiB、单次 ≤10 个文件），超限的
 * 用户可见后果由父级用反馈条说明。
 * 与 `ReferenceTray` 同一口径：重排只用上/下按钮，不做拖拽（这是 a11y 优先的排序方式）。
 * 响应式：布局都在 `creationHome.css`，组件内无断点分支。动画：无。
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Clapperboard,
  ImagePlus,
  Library,
  Plus,
  X,
} from "lucide-react";
import { referenceRoleLabel } from "./ReferenceTray";
import { type ReferenceSlotPlan, referenceKindOf } from "./creationCatalogModel";
import { referenceInputKey } from "./creationComposerModel";

/** 帧槽位的 i18n 名称；`edit_target` 有专属文案，其余角色复用 `ReferenceTray` 的角色标签。 */
export function frameSlotLabel(t: Dict, role: GenerationInputRole): string {
  if (role === "first_frame") return t.generationComposerSlotFirstFrame;
  if (role === "last_frame") return t.generationComposerSlotLastFrame;
  if (role === "edit_target") return t.generationComposerSlotEditTarget;
  return referenceRoleLabel(t, role);
}

/**
 * 一个参考的缩略图。图片直接加载版本 URL；视频与音频只画图标，不去拉首帧（省流量，
 * `mediaVersionId` 也不保证有可预览的派生图）。媒体种类由 `referenceKindOf` 从 label 与 role 判定。
 */
function ReferenceThumb({ input }: { input: GenerationRecipeInput }) {
  const kind = referenceKindOf(input);
  if (kind === "image") {
    return (
      <img
        className="gc-ref-media"
        src={mediaVersionUrl(input.mediaVersionId)}
        alt=""
        loading="lazy"
      />
    );
  }
  if (kind === "video") {
    return (
      <span className="gc-ref-media gc-ref-media-icon" aria-hidden="true">
        <Clapperboard size={20} />
      </span>
    );
  }
  return (
    <span className="gc-ref-media gc-ref-media-icon" aria-hidden="true">
      <AudioLines size={20} />
    </span>
  );
}

/** 参考舞台的渲染入参；所有变更都是「报告给父级」，组件不改 recipe。 */
export interface ComposerReferenceStageProps {
  inputs: readonly GenerationRecipeInput[];
  plan: ReferenceSlotPlan;
  /** 首尾帧按双槽展示；智能多帧按有序图片池展示。 */
  variant?: "first-last" | "smart-multi-frame";
  /** 被冲突流程标记的输入身份键（`versionId:role`），命中的槽位/缩略图描边。 */
  conflictKeys: ReadonlySet<string>;
  uploadPending?: boolean;
  /**
   * 打开文件对话框：给了 `role` 就是某个帧槽，缺省是参考池。父级没接上传 transport 时整个 prop 缺失
   * ——槽位与「+」块此时不假装自己是选择器。
   */
  onPick?: (role?: GenerationInputRole) => void;
  onOpenLibrary?: () => void;
  /** 按身份键移除；父级负责重映射与降级（清空后退回文生路线）。 */
  onRemove: (key: string) => void;
  /** 把序号 `ordinal` 的参考上移（-1）或下移（+1）；父级重算序号。 */
  onMove: (ordinal: number, delta: -1 | 1) => void;
}

/** 渲染帧槽位、参考池与媒体库入口；分类只按 `plan`，不按输入数量猜路线。 */
export function ComposerReferenceStage(props: ComposerReferenceStageProps) {
  const { t } = useI18n();
  // 一律按 ordinal 排序后再分组：`recipe.inputs` 不保证有序，序号也是徽标与重排的依据。
  const ordered = [...props.inputs].sort((a, b) => a.ordinal - b.ordinal);
  const frameRoles = new Set(props.plan.frames);
  // 池只收非帧槽输入，所以同一个输入要么是槽位要么在池里，不会渲染两次。
  const pool = ordered.filter((input) => !frameRoles.has(input.role));
  const poolFull = pool.length >= props.plan.pool.max;

  /** 槽位与缩略图共用的移除按钮；可访问名带上槽位/参考名，避免同页多个「移除」不可区分。 */
  const removeButton = (input: GenerationRecipeInput, name: string) => (
    <button
      type="button"
      className="gc-ref-remove"
      aria-label={`${t.generationComposerReferenceRemove} · ${name}`}
      onClick={() => props.onRemove(referenceInputKey(input))}
    >
      <X size={12} aria-hidden="true" />
    </button>
  );

  return (
    <div className="gc-stage" data-reference-tray="true" data-stage-mode={props.variant}>
      {props.plan.frames.map((role, index) => {
        const filled = ordered.find((input) => input.role === role);
        const name = frameSlotLabel(t, role);
        return (
          <div key={role} className="gc-slot-wrap">
            {index > 0 && <span className="gc-slot-link" aria-hidden="true" />}
            <div
              className="gc-slot"
              data-slot={role}
              data-filled={filled ? "true" : undefined}
              data-reference-role={filled?.role}
              data-conflict={
                filled && props.conflictKeys.has(referenceInputKey(filled)) ? "true" : undefined
              }
            >
              <button
                type="button"
                className="gc-slot-button"
                aria-label={interpolateMessage(t.generationComposerSlotUpload, { slot: name })}
                // 上传进行中或父级没接上传时不能打开选择器；槽位仍显示已填的缩略图。
                disabled={props.uploadPending === true || !props.onPick}
                onClick={() => props.onPick?.(role)}
              >
                {filled ? (
                  <ReferenceThumb input={filled} />
                ) : (
                  <ImagePlus size={20} aria-hidden="true" />
                )}
              </button>
              <span className="gc-slot-label">{name}</span>
              {filled && removeButton(filled, name)}
            </div>
          </div>
        );
      })}

      {/* 池整块只在「有容量」或「里面已有东西」时渲染：路线不需要参考池、池也空着时不占位。 */}
      {(props.plan.pool.max > 0 || pool.length > 0) && (
        <ul className="gc-pool" aria-label={t.generationComposerReferencesLabel}>
          {pool.map((input, index) => {
            const name = `${referenceRoleLabel(t, input.role)} #${input.ordinal + 1}`;
            const kindNotAllowed = !props.plan.pool.kinds.includes(referenceKindOf(input));
            return (
              <li
                key={referenceInputKey(input)}
                className="gc-ref"
                data-reference-role={input.role}
                // 路线不需要池（max === 0）时仍显示残留输入并标孤儿：不静默消失，由 composer 的
                // 确认移除流程解释它们（D-009）。
                data-orphan={props.plan.pool.max === 0 ? "true" : undefined}
                data-conflict={
                  props.conflictKeys.has(referenceInputKey(input)) || kindNotAllowed
                    ? "true"
                    : undefined
                }
              >
                <ReferenceThumb input={input} />
                <span className="gc-ref-badge">{index + 1}</span>
                {removeButton(input, name)}
                {/* 只有一个参考时不显示重排按钮：没有可换的位置。 */}
                {pool.length > 1 && (
                  <span className="gc-ref-order">
                    <button
                      type="button"
                      aria-label={t.generationComposerReferenceMoveUp}
                      disabled={index === 0}
                      onClick={() => props.onMove(input.ordinal, -1)}
                    >
                      <ArrowLeft size={11} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={t.generationComposerReferenceMoveDown}
                      disabled={index === pool.length - 1}
                      onClick={() => props.onMove(input.ordinal, 1)}
                    >
                      <ArrowRight size={11} aria-hidden="true" />
                    </button>
                  </span>
                )}
              </li>
            );
          })}
          {/* 「+」块：满池后消失（上限来自能力投影，不由本组件兜底）；计数行始终按 max > 0 显示。 */}
          {props.onPick && props.plan.pool.max > 0 && !poolFull && (
            <li className="gc-ref gc-ref-add">
              <button
                type="button"
                className="gc-slot-button"
                aria-label={t.generationComposerPoolAdd}
                disabled={props.uploadPending === true}
                onClick={() => props.onPick?.()}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            </li>
          )}
          {props.plan.pool.max > 0 && (
            <li className="gc-pool-count" aria-hidden="true">
              {interpolateMessage(t.generationComposerPoolCount, {
                count: String(pool.length),
                max: String(props.plan.pool.max),
              })}
            </li>
          )}
        </ul>
      )}

      {props.onOpenLibrary && (
        <button type="button" className="gc-library" onClick={props.onOpenLibrary}>
          <Library size={14} aria-hidden="true" />
          <span>{t.generationComposerFromLibrary}</span>
        </button>
      )}
    </div>
  );
}
