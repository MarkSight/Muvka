export type RewriteWritebackStatus = "idle" | "staged" | "accepted" | "store_only" | "discarded";

export const REWRITE_CANDIDATE_HISTORY_MAX = 10;

export interface RewriteCandidate {
  id: string;
  text: string;
  createdAt?: number;
}

export interface RewriteAnchorState {
  anchorId: string;
  status: RewriteWritebackStatus;
  candidates: RewriteCandidate[];
  currentCandidateId?: string;
  acceptedText?: string;
  storedText?: string;
  discardedCandidateId?: string;
  lastTransition?: RewriteWritebackStatus;
}

export interface UndoableRewriteCommand {
  id: string;
  label: string;
  inverse: () => void;
}

export interface UndoableCommandRegistry {
  register(command: UndoableRewriteCommand): void;
}

/** G1 撤销原语落地后替换本实现，调用点签名保持不变。 */
export const undoableCommandRegistry: UndoableCommandRegistry = {
  register(command) {
    if (typeof console !== "undefined") {
      console.debug("[rewrite-undo-stub]", command.id);
    }
  },
};

function cloneState(state: RewriteAnchorState): RewriteAnchorState {
  return {
    ...state,
    candidates: state.candidates.map((candidate) => ({ ...candidate })),
  };
}

export class RewriteAnchorController {
  private current: RewriteAnchorState;
  private sequence = 0;
  private lastUndoCommand: UndoableRewriteCommand | undefined;

  constructor(
    anchorId: string,
    private readonly registry: UndoableCommandRegistry = undoableCommandRegistry,
  ) {
    this.current = {
      anchorId,
      status: "idle",
      candidates: [],
    };
  }

  get state(): RewriteAnchorState {
    return this.getState();
  }

  getState(): RewriteAnchorState {
    return cloneState(this.current);
  }

  stage(candidate: RewriteCandidate | string): RewriteAnchorState {
    const normalized =
      typeof candidate === "string"
        ? { id: this.nextCandidateId(), text: candidate }
        : {
            ...candidate,
            id: candidate.id || this.nextCandidateId(),
          };
    const candidates = [...this.current.candidates, normalized].slice(
      -REWRITE_CANDIDATE_HISTORY_MAX,
    );
    this.current = {
      ...this.current,
      status: "staged",
      candidates,
      currentCandidateId: normalized.id,
      acceptedText: undefined,
      storedText: undefined,
      discardedCandidateId: undefined,
      lastTransition: "staged",
    };
    return this.getState();
  }

  accept(text?: string): RewriteAnchorState {
    const candidate = this.current.candidates.find(
      (entry) => entry.id === this.current.currentCandidateId,
    );
    const acceptedText = text ?? candidate?.text;
    if (acceptedText === undefined) return this.getState();

    const command: UndoableRewriteCommand = {
      id: `${this.current.anchorId}:accept:${candidate?.id ?? this.sequence++}`,
      label: "Accept rewrite",
      inverse: () => undefined,
    };
    this.registry.register(command);
    this.lastUndoCommand = command;
    this.current = {
      ...this.current,
      status: "accepted",
      acceptedText,
      lastTransition: "accepted",
    };
    return this.getState();
  }

  storeOnly(text?: string): RewriteAnchorState {
    const candidate = this.current.candidates.find(
      (entry) => entry.id === this.current.currentCandidateId,
    );
    const storedText = text ?? candidate?.text;
    if (storedText === undefined) return this.getState();

    this.current = {
      ...this.current,
      status: "store_only",
      storedText,
      lastTransition: "store_only",
    };
    return this.getState();
  }

  discard(): RewriteAnchorState {
    this.current = {
      ...this.current,
      status: "discarded",
      discardedCandidateId: this.current.currentCandidateId,
      lastTransition: "discarded",
    };
    return this.getState();
  }

  /** The G1 stub is intentionally observable but does not mutate editor text. */
  undo(): RewriteAnchorState {
    this.lastUndoCommand?.inverse();
    return this.getState();
  }

  private nextCandidateId(): string {
    this.sequence += 1;
    return `${this.current.anchorId}:candidate:${this.sequence}`;
  }
}

export function createRewriteAnchorState(
  anchorId: string,
  registry: UndoableCommandRegistry = undoableCommandRegistry,
): RewriteAnchorController {
  return new RewriteAnchorController(anchorId, registry);
}
