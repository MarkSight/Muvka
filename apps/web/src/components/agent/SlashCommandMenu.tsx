"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import type { SlashCommand } from "./agentComposerAssist";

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
      className="absolute bottom-full left-2 right-2 z-10 mb-1 rounded border border-edge bg-panel p-1 shadow-lg"
      aria-label={t.slashCommand}
      data-command-menu
    >
      {commands.map((command) => (
        <button
          key={command.id}
          type="button"
          className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent/20"
          onClick={() => onSelect(command)}
        >
          /{command.id}
        </button>
      ))}
    </div>
  );
}
