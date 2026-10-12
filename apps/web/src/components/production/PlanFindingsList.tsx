"use client";

import { interpolateMessage } from "@/lib/i18n/interpolate";
/**
 * 分镜规划警示列表（D-319 / D-322）：台词放不下、说话人缺参考、运镜重复、缺字段、画内文字、剧本密度失衡等。
 *
 * 数据通道：`storyboardPlanFindings` 现算的结构化警示（只带码与证据数据）→ 调用方 → 本组件；
 * 文案由本组件按当前语言生成（字典 key `planFinding_<码>`），警示只提醒、不阻断写入也不改分镜。
 * 呈现：每条一句白话 + 涉及的镜号（`shotLabelOf` 把分镜 id 映射成镜号；集层面的警示写「整集」）。
 * 状态：空列表不渲染任何东西。样式只用登记的 warning 语义 token，Dark / Light 自动跟随。
 */
import { dictLookup } from "@/lib/i18n/lookup";
import { useI18n } from "@/lib/i18n/provider";
import type { StoryboardPlanFinding } from "@/lib/server/storyboardPlanValidator";

export function PlanFindingsList({
  findings,
  shotLabelOf,
}: {
  findings: readonly StoryboardPlanFinding[];
  /** 分镜 id → 界面上的镜号（如 `2-3`，场-镜）；查不到返回 null（该镜不出现在镜号里）。 */
  shotLabelOf: (storyboardId: string) => string | null;
}) {
  const { t } = useI18n();
  if (findings.length === 0) return null;
  return (
    <section
      aria-label={t.planFindingsTitle}
      className="space-y-1 rounded-lg border border-status-warning-border bg-status-warning-soft p-3 text-13 text-status-warning-fg"
    >
      <h4 className="text-12 font-medium">{t.planFindingsTitle}</h4>
      <ul className="space-y-1">
        {findings.map((finding, index) => {
          const text = dictLookup(t, `planFinding_${finding.code}`);
          if (!text) return null;
          const labels = finding.shotIds
            .map(shotLabelOf)
            .filter((value): value is string => value !== null);
          return (
            // 同一个码可以在不同镜头段重复出现，顺序固定（校验器按镜序产出），用序号做 key 足够稳定。
            <li key={`${finding.code}-${index}`} className="space-y-0.5">
              <p>{text}</p>
              <p className="text-12 opacity-80">
                {finding.shotIds.length === 0
                  ? t.planFindingEpisode
                  : labels.length > 0
                    ? interpolateMessage(t.planFindingShots, { shots: labels.join(", ") })
                    : null}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
