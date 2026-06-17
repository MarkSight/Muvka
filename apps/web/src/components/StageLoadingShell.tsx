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
    <div className={`panel flex items-center justify-center text-sm text-zinc-500 ${className}`}>
      <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-700 border-t-accent" />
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
      <h1 className="text-lg font-semibold text-white">{title}</h1>
      {children}
      <LoadingPanel label={loadingLabel} />
    </div>
  );
}
