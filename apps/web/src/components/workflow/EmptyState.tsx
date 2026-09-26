"use client";

/**
 * 空状态卡片：一个标题、一段说明、可选的模板快捷块和一到两个按钮，工作流引导与列表页共用同一套外观。
 *
 * 数据来源：`EmptyStateSpec`（`./emptyStateContract`）里的 i18n key 与回调；文案全从字典查，查不到就
 * 显示 key 本身。本组件不取数据、不发请求，按钮动作由调用方给。
 * 状态集合：只表达空/未开始/已完成三种语义，靠 `variant` 区分样式；没有 loading 与 error 态，
 * 加载中与失败由调用方自己渲染。
 * 响应式：模板块默认 1 列，`sm`（≥640px）起 3 列，最多取前 3 个模板；按钮区 `flex-wrap` 折行。动画：无。
 * 被 `apps/web/src/components/workflow/EmptyState.test.tsx` 按源码文本扫描：必须保留
 * `spec.primaryCta`、`cta.href`、`template_gallery` 的调用形态。
 */
import { useI18n } from "@/lib/i18n/provider";
import { CheckCircle2, FileInput, GraduationCap, Lightbulb, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import type { EmptyStateCta, EmptyStateSpec } from "./emptyStateContract";

/** 图标白名单；`iconKey` 不在表里时退回 `action` 那盏灯泡，不让卡片缺图标。 */
const ICONS = {
  check: CheckCircle2,
  education: GraduationCap,
  import: FileInput,
  plus: Plus,
  sparkles: Sparkles,
  action: Lightbulb,
};

/**
 * 渲染一张空状态卡片。
 *
 * `variant` 为 `celebratory` 时用成功色背景，其余用中性底；只有 `template_gallery` 且传了 `templates`
 * 才渲染模板块。`iconKey` 在契约里是普通字符串，越界值走白名单兜底。
 */
export function EmptyState({ spec }: { spec: EmptyStateSpec }) {
  const { t } = useI18n();
  const Icon = ICONS[spec.iconKey as keyof typeof ICONS] ?? Lightbulb;
  const text = (key: string) => (t as Record<string, string>)[key] ?? key;
  return (
    <div
      className={`flex min-h-40 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line px-6 py-8 text-center ${spec.variant === "celebratory" ? "bg-status-success-soft" : "bg-surface/30"}`}
    >
      <Icon
        className={`h-7 w-7 ${spec.variant === "celebratory" ? "text-status-success-fg" : "text-accent-fg"}`}
        aria-hidden="true"
      />
      <div className="space-y-1">
        <h2 className="text-sm font-medium text-fg">{text(spec.titleKey)}</h2>
        <p className="max-w-md text-xs leading-5 text-fg-subtle">{text(spec.bodyKey)}</p>
      </div>
      {spec.variant === "template_gallery" && spec.templates && (
        <div className="grid w-full max-w-lg grid-cols-1 gap-2 sm:grid-cols-3">
          {spec.templates.slice(0, 3).map((template) => (
            <button
              key={template.id}
              type="button"
              className="rounded-xl border border-line p-2 text-left text-xs text-fg-muted hover:border-accent"
              onClick={template.onClick}
            >
              {text(template.titleKey)}
              {template.bodyKey && (
                <span className="mt-1 block text-11 text-fg-subtle">{text(template.bodyKey)}</span>
              )}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap justify-center gap-2">
        {spec.primaryCta && (
          <Cta cta={spec.primaryCta} className="btn" text={text(spec.primaryCta.labelKey)} />
        )}
        {spec.secondaryCta && (
          <Cta
            cta={spec.secondaryCta}
            className="btn-ghost"
            text={text(spec.secondaryCta.labelKey)}
          />
        )}
      </div>
    </div>
  );
}

/** 一个按钮位：给了 `href` 就用 `Link`，否则用 `button` 接 `onClick`；两者都缺时按钮点了不动。 */
function Cta({ cta, className, text }: { cta: EmptyStateCta; className: string; text: string }) {
  if (cta.href)
    return (
      <Link className={className} href={cta.href}>
        {text}
      </Link>
    );
  return (
    <button type="button" className={className} onClick={cta.onClick}>
      {text}
    </button>
  );
}
