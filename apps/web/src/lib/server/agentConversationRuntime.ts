import type { SessionEvent } from "@markartland/agent";

interface ActiveTurn {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  startedAt: number;
  events: SessionEvent[];
  settled: Promise<void>;
}

interface BeginOptions {
  projectId: string;
  sessionId: string;
  controller: AbortController;
  settled?: Promise<void>;
}

function turnKey(projectId: string, sessionId: string) {
  return `${projectId}:${sessionId}`;
}

export function createAgentTurnRegistry() {
  const activeTurns = new Map<string, ActiveTurn>();

  return {
    begin(options: BeginOptions): ActiveTurn & { previous?: ActiveTurn } {
      const key = turnKey(options.projectId, options.sessionId);
      const previous = activeTurns.get(key);
      previous?.controller.abort(new DOMException("Agent turn superseded", "AbortError"));
      const turn: ActiveTurn = {
        projectId: options.projectId,
        sessionId: options.sessionId,
        controller: options.controller,
        settled: options.settled ?? Promise.resolve(),
        startedAt: Date.now(),
        events: [],
      };
      activeTurns.set(key, turn);
      return { ...turn, previous };
    },
    /** Start a turn only when the conversation is idle; never abort a winner. */
    beginIfIdle(options: BeginOptions): ActiveTurn | null {
      const key = turnKey(options.projectId, options.sessionId);
      if (activeTurns.has(key)) return null;
      const turn: ActiveTurn = {
        projectId: options.projectId,
        sessionId: options.sessionId,
        controller: options.controller,
        startedAt: Date.now(),
        events: [],
        settled: options.settled ?? Promise.resolve(),
      };
      activeTurns.set(key, turn);
      return turn;
    },
    record(projectId: string, sessionId: string, event: SessionEvent): void {
      activeTurns.get(turnKey(projectId, sessionId))?.events.push(event);
    },
    finish(projectId: string, sessionId: string, controller: AbortController): void {
      const key = turnKey(projectId, sessionId);
      if (activeTurns.get(key)?.controller === controller) activeTurns.delete(key);
    },
    cancel(projectId: string, sessionId?: string | null): void {
      if (sessionId) {
        activeTurns
          .get(turnKey(projectId, sessionId))
          ?.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
        return;
      }
      for (const turn of activeTurns.values()) {
        if (turn.projectId === projectId) {
          turn.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
        }
      }
    },
    async cancelAndWait(projectId: string, sessionId: string): Promise<void> {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      if (!turn) return;
      turn.controller.abort(new DOMException("Agent turn cancelled", "AbortError"));
      await turn.settled.catch(() => {});
    },
    /**
     * A point-in-time copy — safe to inspect for the "is a turn running?"
     * indicator without exposing the live, mutating event buffer.
     */
    snapshot(projectId: string, sessionId: string): ActiveTurn | null {
      const turn = activeTurns.get(turnKey(projectId, sessionId));
      return turn ? { ...turn, events: [...turn.events] } : null;
    },
    /**
     * The LIVE turn (its `events` buffer keeps growing as the turn streams).
     * The resume endpoint reads this to replay buffered events and then tail
     * new ones — never mutate the returned object.
     */
    attach(projectId: string, sessionId: string): ActiveTurn | null {
      return activeTurns.get(turnKey(projectId, sessionId)) ?? null;
    },
  };
}

export const agentTurnRegistry = createAgentTurnRegistry();
