"use client";

/**
 * 设置 →「自动化」页签：自动生产总开关与五个门的独立开关。
 *
 * 数据通道：React Query 读写 `/api/settings/automation`（query key `["automation-policy"]` 由本组件
 * 独占）。GET 返回 `{policy, active}`；PUT 只提交本次改动的局部补丁（`{mode}` 或 `{gates: {<门>}}`），
 * 服务端合并后回完整策略，保存成功再失效查询。策略的读写 owner 是 `lib/server/automationPolicy.ts`，
 * 本组件不推导任何门的语义，也不把 `active` 当成第二个事实来源——模式一律读 `policy.mode`。
 *
 * 渲染状态：加载（标题 + `loading` 文案）/ 加载失败（内联错误 + 重试）/ 表单。总开关与每个门都是
 * ARIA radiogroup 里的 `aria-checked` 单选；总开关为 `review` 时逐个门全部不生效，所以门列表整个不渲染，
 * 只留一句自动模式说明。
 *
 * 不变量：
 *   1. 点击即保存：局部补丁只带用户刚改的那一项，不把整份策略回传（避免覆盖其它标签页的改动）；
 *   2. 保存失败时把本地状态回滚到查询缓存里的服务端策略，并 `useFeedbackStore.notify` 报错；
 *   3. 文案全部走 `useI18n().t`，三语 key 由 `lib/i18n/dictionaries.test.ts` 对齐。
 */

import { api } from "@/lib/api";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import type {
  AutomationGateMode,
  AutomationGates,
  AutomationMode,
  AutomationPolicy,
} from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

/** 本组件独占的 query key。 */
const AUTOMATION_QUERY_KEY = ["automation-policy"] as const;

/** 门在设置页里的展示顺序；与 `AutomationGates` 的 key 一一对应。 */
const GATE_ORDER = [
  "candidateAdoption",
  "keyframeApproval",
  "continuityAck",
  "productionDecision",
  "deliveryReview",
] as const;

type GateName = (typeof GATE_ORDER)[number];

/** 每个门的名称与说明文案 key；新增门时在这里补一行，三语字典同步补两个 key。 */
const GATE_COPY: Record<GateName, { label: DictionaryKey; hint: DictionaryKey }> = {
  candidateAdoption: {
    label: "automationGateCandidateAdoption",
    hint: "automationGateCandidateAdoptionHint",
  },
  keyframeApproval: {
    label: "automationGateKeyframeApproval",
    hint: "automationGateKeyframeApprovalHint",
  },
  continuityAck: {
    label: "automationGateContinuityAck",
    hint: "automationGateContinuityAckHint",
  },
  productionDecision: {
    label: "automationGateProductionDecision",
    hint: "automationGateProductionDecisionHint",
  },
  deliveryReview: {
    label: "automationGateDeliveryReview",
    hint: "automationGateDeliveryReviewHint",
  },
};

type DictionaryKey =
  | "automationGateCandidateAdoption"
  | "automationGateCandidateAdoptionHint"
  | "automationGateKeyframeApproval"
  | "automationGateKeyframeApprovalHint"
  | "automationGateContinuityAck"
  | "automationGateContinuityAckHint"
  | "automationGateProductionDecision"
  | "automationGateProductionDecisionHint"
  | "automationGateDeliveryReview"
  | "automationGateDeliveryReviewHint";

/** `GET /api/settings/automation` 的响应形状（`automationPolicyView`）。 */
interface AutomationPolicyView {
  policy: AutomationPolicy;
  /** `mode === "auto"` 的投影；本组件不依赖它，只读 `policy.mode`。 */
  active: boolean;
}

/** 保存时提交的局部补丁；与路由的 `AutomationPolicyPatchSchema` 同形。 */
interface AutomationPatch {
  mode?: AutomationMode;
  gates?: Partial<AutomationGates>;
}

/** 分段单选的共享外观：选中项抬起成底板，未选中项保持中性文字色。 */
function optionClass(selected: boolean) {
  return `rounded-full px-3 py-1.5 text-12 ${
    selected ? "bg-raised text-fg-heading" : "text-fg-muted hover:text-fg"
  }`;
}

/**
 * 自动生产策略的设置页。
 *
 * 总开关决定 `mode`；只有 `mode === "auto"` 时逐门开关才有意义，所以关闭时整段门列表不渲染。
 */
export function AutomationSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: AUTOMATION_QUERY_KEY,
    queryFn: () => api<AutomationPolicyView>("/api/settings/automation"),
  });

  // 本地副本用于点击后立即反馈；服务端数据到达 / 重新拉取时覆盖。
  const [policy, setPolicy] = useState<AutomationPolicy | null>(null);
  const data = query.data;
  useEffect(() => {
    if (data) setPolicy(data.policy);
  }, [data]);

  const save = useMutation({
    mutationFn: (patch: AutomationPatch) =>
      api<AutomationPolicyView>("/api/settings/automation", { method: "PUT", json: patch }),
    onSuccess: (saved) => {
      setPolicy(saved.policy);
      return queryClient.invalidateQueries({ queryKey: AUTOMATION_QUERY_KEY });
    },
    onError: (error) => {
      // 失败回滚到查询缓存里的服务端策略；下一次拉取会再次对齐。
      const cached = queryClient.getQueryData<AutomationPolicyView>(AUTOMATION_QUERY_KEY);
      setPolicy(cached?.policy ?? null);
      const message = error instanceof Error ? error.message : t.automationSaveFailed;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-automation-save" });
    },
  });

  const current = policy ?? data?.policy ?? null;

  if (query.isError) {
    return (
      <section className="space-y-2" data-automation="error">
        <h2 className="text-18 font-medium text-fg-heading">{t.automationSection}</h2>
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-13 text-status-danger-fg"
        >
          <span>{t.operationFailed}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void query.refetch()}>
            {t.retry}
          </button>
        </div>
      </section>
    );
  }
  if (!current) {
    return (
      <section className="space-y-2" data-automation="loading">
        <h2 className="text-18 font-medium text-fg-heading">{t.automationSection}</h2>
        <p className="text-12 text-fg-muted">{t.loading}</p>
      </section>
    );
  }

  /** 总开关：只提交 `{mode}`。 */
  const chooseMode = (mode: AutomationMode) => {
    if (current.mode === mode) return;
    setPolicy({ ...current, mode });
    save.mutate({ mode });
  };

  /** 单个门：只提交 `{gates: {<门>: <档>}}`，服务端与其它门合并。 */
  const chooseGate = (gate: GateName, mode: AutomationGateMode) => {
    if (current.gates[gate] === mode) return;
    setPolicy({ ...current, gates: { ...current.gates, [gate]: mode } });
    save.mutate({ gates: { [gate]: mode } });
  };

  return (
    <section className="space-y-4" data-automation="ready">
      <h2 className="text-18 font-medium text-fg-heading">{t.automationSection}</h2>
      <p className="text-12 text-fg-subtle">{t.automationAutoHint}</p>

      <div className="flex items-center gap-3">
        <span className="w-28 shrink-0 text-12 text-fg-muted">{t.automationSection}</span>
        <div
          role="radiogroup"
          aria-label={t.automationSection}
          data-automation-mode
          className="flex items-center gap-0.5 rounded-full bg-chip p-0.5"
        >
          {(["auto", "review"] as const).map((mode) => {
            const label = mode === "auto" ? t.automationAuto : t.automationReview;
            const selected = current.mode === mode;
            return (
              <button
                key={mode}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: pill buttons in an ARIA radiogroup; native radio inputs cannot render this way.
                role="radio"
                aria-checked={selected}
                aria-label={label}
                className={optionClass(selected)}
                onClick={() => chooseMode(mode)}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {current.mode === "auto" && (
        <div className="space-y-2">
          {GATE_ORDER.map((gate) => {
            const label = t[GATE_COPY[gate].label];
            const hint = t[GATE_COPY[gate].hint];
            return (
              <div
                key={gate}
                data-automation-gate={gate}
                className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-line bg-surface/40 p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <span className="block text-13 font-medium text-fg-heading">{label}</span>
                  <p className="text-12 text-fg-subtle">{hint}</p>
                </div>
                <div
                  role="radiogroup"
                  aria-label={label}
                  className="flex items-center gap-0.5 rounded-full bg-chip p-0.5"
                >
                  {(["auto", "manual"] as const).map((mode) => {
                    const optionLabel = mode === "auto" ? t.automationAuto : t.automationManual;
                    const selected = current.gates[gate] === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        // biome-ignore lint/a11y/useSemanticElements: pill buttons in an ARIA radiogroup; native radio inputs cannot render this way.
                        role="radio"
                        aria-checked={selected}
                        aria-label={optionLabel}
                        className={optionClass(selected)}
                        onClick={() => chooseGate(gate, mode)}
                      >
                        {optionLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
