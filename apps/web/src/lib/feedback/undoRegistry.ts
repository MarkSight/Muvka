export interface UndoCommand {
  id: string;
  scope: string;
  label: string;
  execute: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  expiresAt?: number;
}

export type UndoRunResult =
  | { ok: true }
  | { ok: false; reason: string }
  | { ok: false; reason: "not_found" | "expired" | "execute_threw" };

const commands = new Map<string, UndoCommand>();

export function registerUndoAction(command: UndoCommand): () => void {
  if (commands.has(command.id)) {
    throw new Error(`undo action already registered: ${command.id}`);
  }
  if (command.expiresAt !== undefined && command.expiresAt <= Date.now()) {
    throw new Error(`undo action is already expired: ${command.id}`);
  }
  commands.set(command.id, command);
  return () => commands.delete(command.id);
}

export function hasUndoAction(id: string) {
  return commands.has(id);
}

export async function runUndoAction(id: string): Promise<UndoRunResult> {
  const command = commands.get(id);
  if (!command) return { ok: false, reason: "not_found" };
  commands.delete(id);
  if (command.expiresAt !== undefined && command.expiresAt <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  try {
    return await command.execute();
  } catch {
    return { ok: false, reason: "execute_threw" };
  }
}

export function resetUndoRegistry() {
  commands.clear();
}
