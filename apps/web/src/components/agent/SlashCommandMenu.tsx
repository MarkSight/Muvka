"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import type { SlashCommand } from "./agentComposerAssist";

/**
 * 斜杠命令候选菜单。
 *
 * 只负责列出候选并回传选中的命令；命令文本怎么插入输入框（替换当前行）由 `ChatInput` 决定，
 * 匹配规则在 `agentComposerAssist`。候选为空时渲染 null，不占位。
 */
export function SlashCommandMenu({
  commands,
  onSelect,
}: {
  commands: readonly SlashCommand[];
  onSelect: (command: SlashCommand) => void;
}) {
  const { t } = useI18n();
  if (commands.length === 0) return null;
  return (
    <div
      className="panel-popover absolute bottom-full left-2 right-2 z-menu mb-1 p-1.5"
      aria-label={t.slashCommand}
      data-command-menu
    >
      {commands.map((command) => (
        <button
          key={command.id}
          type="button"
          className="block w-full rounded-lg px-2.5 py-1 text-left text-13 text-fg hover:bg-hover-panel"
          onClick={() => onSelect(command)}
        >
          /{command.id}
        </button>
      ))}
    </div>
  );
}
