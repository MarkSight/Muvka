export interface CanvasCommand<T> {
  before: T;
  after: T;
  mergeKey?: string;
}

export interface CanvasCheckpoint<T> {
  state: T;
  commands: CanvasCommand<T>[];
  cursor: number;
}

/**
 * Bounded local history for reversible canvas-only state. Persistence accepts
 * a checkpoint; a rejected save restores the last accepted checkpoint and
 * its history, so failed writes never become undoable "facts".
 */
export class CanvasCommandStack<T> {
  private commands: CanvasCommand<T>[] = [];
  private cursor = 0;
  private checkpoint: CanvasCheckpoint<T>;

  /**
   * Always invoked as a plain call, never as a method on this instance.
   * `structuredClone` is a WebIDL operation on the global object: given any
   * other receiver the browser throws `TypeError: Illegal invocation`. Node
   * has no such receiver check, so calling it as a method passed every unit
   * test here and still crashed the canvas page on mount in a real browser.
   */
  private readonly cloneState: (state: T) => T;

  constructor(
    initial: T,
    private readonly limit = 80,
    clone: (state: T) => T = structuredClone,
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("Canvas history limit must be a positive integer");
    }
    this.cloneState = (state) => clone(state);
    this.checkpoint = { state: clone(initial), commands: [], cursor: 0 };
  }

  get canUndo() {
    return this.cursor > 0;
  }

  get canRedo() {
    return this.cursor < this.commands.length;
  }

  reset(state: T) {
    this.commands = [];
    this.cursor = 0;
    this.checkpoint = { state: this.cloneState(state), commands: [], cursor: 0 };
  }

  record(command: CanvasCommand<T>): T {
    const nextCommand = {
      ...command,
      before: this.cloneState(command.before),
      after: this.cloneState(command.after),
    };
    this.commands = this.commands.slice(0, this.cursor);
    const previous = this.commands.at(-1);
    if (nextCommand.mergeKey && previous?.mergeKey === nextCommand.mergeKey) {
      previous.after = nextCommand.after;
    } else {
      this.commands.push(nextCommand);
      if (this.commands.length > this.limit) this.commands.shift();
    }
    this.cursor = this.commands.length;
    return this.cloneState(nextCommand.after);
  }

  undo(): T | null {
    if (!this.canUndo) return null;
    this.cursor -= 1;
    const state = this.commands[this.cursor]?.before;
    return state == null ? null : this.cloneState(state);
  }

  redo(): T | null {
    if (!this.canRedo) return null;
    const state = this.commands[this.cursor]?.after ?? null;
    this.cursor += 1;
    return state == null ? null : this.cloneState(state);
  }

  acceptCheckpoint(state: T) {
    this.checkpoint = this.createCheckpoint(state);
  }

  createCheckpoint(state: T): CanvasCheckpoint<T> {
    return {
      state: this.cloneState(state),
      commands: this.commands.map((command) => ({
        ...command,
        before: this.cloneState(command.before),
        after: this.cloneState(command.after),
      })),
      cursor: this.cursor,
    };
  }

  acceptCheckpointCandidate(checkpoint: CanvasCheckpoint<T>) {
    this.checkpoint = {
      state: this.cloneState(checkpoint.state),
      commands: checkpoint.commands.map((command) => ({
        ...command,
        before: this.cloneState(command.before),
        after: this.cloneState(command.after),
      })),
      cursor: checkpoint.cursor,
    };
  }

  rejectPending(): T {
    this.commands = this.checkpoint.commands.map((command) => ({
      ...command,
      before: this.cloneState(command.before),
      after: this.cloneState(command.after),
    }));
    this.cursor = this.checkpoint.cursor;
    return this.cloneState(this.checkpoint.state);
  }
}

/**
 * Serialises layout writes and ties each write to the exact local-history
 * checkpoint that produced it. An older failed write cannot roll back newer
 * input that is already queued; only the latest failed candidate is rejected.
 */
export class CanvasCheckpointSaver<T> {
  private tail: Promise<void> = Promise.resolve();
  private latestRequested = 0;

  constructor(
    private readonly stack: CanvasCommandStack<T>,
    private readonly save: (state: T) => Promise<unknown>,
    private readonly onReject: (state: T) => void,
    private readonly onAccept?: () => void,
  ) {}

  enqueue(state: T) {
    const sequence = ++this.latestRequested;
    const candidate = this.stack.createCheckpoint(state);
    const run = async () => {
      try {
        await this.save(candidate.state);
        this.stack.acceptCheckpointCandidate(candidate);
        this.onAccept?.();
      } catch {
        if (sequence === this.latestRequested) {
          this.onReject(this.stack.rejectPending());
        }
      }
    };
    this.tail = this.tail.then(run, run);
    return this.tail;
  }
}
