"use client";

/**
 * 把共享的 `ConfirmationDescriptor`（只带 i18n key）翻成文案，交给 `ConfirmDialog` 的 `useConfirm` 弹窗。
 *
 * 数据通道：`packages/shared/src/workflowGuide.ts` 的描述符 → 本 hook → `useConfirm`；一个 hook 实例
 * 配一个对话框。
 * 边界：只查字典和替换占位符，不判断操作是否危险（样式看 descriptor 的 `destructive`），也不发请求。
 * 降级：字典查不到 key 时直接把 key 当文案显示，参数缺失时保留 `{name}` 原文，好让缺配置一眼可见。
 */
import { useConfirm } from "@/components/ConfirmDialog";
import { useI18n } from "@/lib/i18n/provider";
import type { ConfirmationDescriptor } from "@markartland/shared";
import { useCallback } from "react";

/** 转出共享的确认描述符类型，调用方不必再从 `@markartland/shared` 导一次。 */
export type { ConfirmationDescriptor };

/**
 * 替换模板里的 `{name}` 占位符。
 *
 * 参数缺失时原样留下 `{name}`，不替换成空串；占位符名限 `[a-zA-Z0-9_]`，与描述符里的写法一致。
 */
function formatMessage(template: string, params?: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    params?.[key] === undefined ? `{${key}}` : String(params[key]),
  );
}

/**
 * 返回确认函数与配套的 `dialog`：`confirm(descriptor)` 只在用户接受时 resolve true。
 *
 * 调用方必须把 `dialog` 渲染一次；取消、点遮罩或宿主卸载都 resolve false（语义见 `useConfirm`）。
 * 依赖 `t`，切换语言后 `confirm` 是新函数，别把它存进长期引用。
 */
export function useConfirmWorkflowAction() {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const run = useCallback(
    (descriptor: ConfirmationDescriptor) => {
      const dictionary = t as Record<string, string>;
      return confirm({
        title: dictionary[descriptor.titleKey] ?? descriptor.titleKey,
        message: formatMessage(
          dictionary[descriptor.messageKey] ?? descriptor.messageKey,
          descriptor.messageParams,
        ),
        confirmLabel: descriptor.confirmLabelKey
          ? (dictionary[descriptor.confirmLabelKey] ?? descriptor.confirmLabelKey)
          : undefined,
        destructive: descriptor.destructive,
      });
    },
    [confirm, t],
  );
  return { confirm: run, dialog };
}
