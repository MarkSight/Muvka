/**
 * 参考槽位 role → 中文标签 + 数量上限的只读展示层映射（D-009 / L4）。
 *
 * 纯展示层常量表：不校验、不改变 `videoTrackReferences.role` 的取值集合，
 * 只是把已知 role 翻译成人话。未知 role 不隐藏、不报错——调用方对未知 role
 * 应直接显示原始 role 值 + 通用图标，缺失映射不得阻断渲染。
 * 新增 role 只加表项，不改判断逻辑。
 */

export interface ReferenceRoleLabel {
  label: string;
  /** 该槽位允许的最大引用数量；缺省表示不限制。 */
  maxCount?: number;
}

export const ROLE_LABELS: Record<string, ReferenceRoleLabel> = {
  identity_ref: { label: "身份参考", maxCount: 1 },
  style_ref: { label: "风格参考", maxCount: 3 },
  first_frame: { label: "首帧", maxCount: 1 },
  last_frame: { label: "尾帧", maxCount: 1 },
  reference_image: { label: "参考图" },
  voice: { label: "语音", maxCount: 1 },
  bgm: { label: "配乐", maxCount: 1 },
};

export function resolveReferenceRoleLabel(role: string): ReferenceRoleLabel {
  return ROLE_LABELS[role] ?? { label: role };
}
