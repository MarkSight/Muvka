"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import type { KeyboardEvent } from "react";
import { useMemo, useRef, useState } from "react";

interface MentionAsset {
  id: string;
  type: string;
  name: string;
}

export function MentionTextarea({
  projectId,
  value,
  onChange,
  className,
  placeholder,
  onKeyDown,
}: {
  projectId: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  placeholder?: string;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const assets = useQuery({
    queryKey: ["mention-assets", projectId],
    queryFn: () => api<{ assets: MentionAsset[] }>(`/api/projects/${projectId}/assets`),
  });
  const matches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return (assets.data?.assets ?? [])
      .filter((asset) => asset.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [assets.data, mentionQuery]);

  function handleChange(next: string, caret: number) {
    onChange(next);
    const before = next.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1] ?? ""))) {
      const token = before.slice(at + 1);
      if (!token.includes("]") && !token.includes(" ")) {
        setMentionQuery(token);
        return;
      }
    }
    setMentionQuery(null);
  }

  function insert(asset: MentionAsset) {
    const el = ref.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    onChange(`${before.slice(0, at)}@[asset:${asset.id}] ${value.slice(caret)}`);
    setMentionQuery(null);
    el?.focus();
  }

  return (
    <div className="relative">
      {matches.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-md border border-edge bg-panel shadow-lg">
          <p className="px-2 pt-1 text-[10px] uppercase tracking-wide text-zinc-600">
            {t.mentionHint}
          </p>
          {matches.map((asset) => (
            <button
              key={asset.id}
              type="button"
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-xs text-zinc-300 hover:bg-accent/20"
              onClick={() => insert(asset)}
            >
              <span className="chip bg-zinc-800 text-zinc-500">{asset.type}</span>
              <span className="truncate">{asset.name}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        className={className}
        placeholder={placeholder}
        value={value}
        onChange={(event) => handleChange(event.target.value, event.target.selectionStart)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
