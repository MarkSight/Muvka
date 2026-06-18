import type { ProjectChange } from "@markartland/shared";

export interface ProjectChangeEvent {
  projectId: string;
  changes: ProjectChange[];
}

type Listener = (event: ProjectChangeEvent) => void;

const listeners = new Set<Listener>();

export function publishProjectChanges(event: ProjectChangeEvent): void {
  if (event.changes.length === 0) return;
  for (const listener of listeners) listener(event);
}

export function subscribeProjectChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
