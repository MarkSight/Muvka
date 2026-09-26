"use client";

import type { ReactNode } from "react";

export function LoadingPanel({
  label,
  className = "min-h-40",
}: {
  label: string;
  className?: string;
}) {
  return (
    <div className={`panel flex items-center justify-center text-14 text-fg-muted ${className}`}>
      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-accent" />
      <span className="ml-2">{label}</span>
    </div>
  );
}

export function StageLoadingShell({
  title,
  loadingLabel,
  children,
}: {
  title: ReactNode;
  loadingLabel: string;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <h1 className="text-18 font-medium text-fg-heading">{title}</h1>
      {children}
      <LoadingPanel label={loadingLabel} />
    </div>
  );
}
