"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { useI18n } from "@/lib/i18n/provider";
import type { ConfirmationDescriptor } from "@markartland/shared";
import { useCallback } from "react";

export type { ConfirmationDescriptor };

function formatMessage(template: string, params?: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    params?.[key] === undefined ? `{${key}}` : String(params[key]),
  );
}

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
