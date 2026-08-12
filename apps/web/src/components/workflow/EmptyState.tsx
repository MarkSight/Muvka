"use client";

import { useI18n } from "@/lib/i18n/provider";
import { CheckCircle2, FileInput, GraduationCap, Lightbulb, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import type { EmptyStateCta, EmptyStateSpec } from "./emptyStateContract";

const ICONS = {
  check: CheckCircle2,
  education: GraduationCap,
  import: FileInput,
  plus: Plus,
  sparkles: Sparkles,
  action: Lightbulb,
};

export function EmptyState({ spec }: { spec: EmptyStateSpec }) {
  const { t } = useI18n();
  const Icon = ICONS[spec.iconKey as keyof typeof ICONS] ?? Lightbulb;
  const text = (key: string) => (t as Record<string, string>)[key] ?? key;
  return (
    <div
      className={`flex min-h-40 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-edge px-6 py-8 text-center ${spec.variant === "celebratory" ? "bg-emerald-950/10" : "bg-surface/30"}`}
    >
      <Icon
        className={`h-7 w-7 ${spec.variant === "celebratory" ? "text-emerald-400" : "text-accent"}`}
        aria-hidden="true"
      />
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-zinc-200">{text(spec.titleKey)}</h2>
        <p className="max-w-md text-xs leading-5 text-zinc-500">{text(spec.bodyKey)}</p>
      </div>
      {spec.variant === "template_gallery" && spec.templates && (
        <div className="grid w-full max-w-lg grid-cols-1 gap-2 sm:grid-cols-3">
          {spec.templates.slice(0, 3).map((template) => (
            <button
              key={template.id}
              type="button"
              className="rounded border border-edge p-2 text-left text-xs text-zinc-300 hover:border-accent/50"
              onClick={template.onClick}
            >
              {text(template.titleKey)}
              {template.bodyKey && (
                <span className="mt-1 block text-[11px] text-zinc-500">
                  {text(template.bodyKey)}
                </span>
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
