"use client";

/**
 * 重试确认门的 hook：各个重试入口（任务卡、任务表格行、制作页视频轨）共用，规则只写在 `retryPolicy`。
 *
 * 用法：`const { guard, dialog } = useRetryGuard()`，点击时 `if (await guard(kind)) 提交`，并在组件树里渲染一次 `dialog`。
 * 状态：无待决确认时 `dialog` 为 null；同一 hook 实例同一时刻只允许一个待决确认（见 `useConfirm`）。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { type RetryKind, retryConfirm } from "@/lib/client/retryPolicy";
import { useI18n } from "@/lib/i18n/provider";
import { useCallback } from "react";

export function useRetryGuard() {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  /** 不需要确认的类别立即放行；有重复风险的类别在用户确认后才返回 true。 */
  const guard = useCallback(
    async (kind: RetryKind): Promise<boolean> => {
      const options = retryConfirm(kind, t);
      return options ? await confirm(options) : true;
    },
    [confirm, t],
  );
  return { guard, dialog };
}
