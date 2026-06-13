import type { AgentSession } from "./session.js";

/**
 * Idle-time maintenance: when the user has been quiet for `idleAfterMs`,
 * compress creative history in the background and pre-warm the next cache
 * window so the next message gets a warm first token.
 */
export class IdleManager {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly session: AgentSession,
    private readonly idleAfterMs: number = 90_000,
  ) {}

  /** Call on every user interaction to reset the idle clock. */
  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), this.idleAfterMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.session.idleMaintain();
    } catch {
      // Idle maintenance is best-effort; a failure must never surface to the user.
    } finally {
      this.running = false;
    }
  }
}
