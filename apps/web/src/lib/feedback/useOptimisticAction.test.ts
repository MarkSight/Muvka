import { describe, expect, it, vi } from "vitest";
import { type OptimisticActionState, runOptimisticAction } from "./useOptimisticAction";

describe("useOptimisticAction orchestration", () => {
  it("runs optimistic, execute, and success in order", async () => {
    const events: string[] = [];
    let state: OptimisticActionState<string> = { status: "idle", result: null, error: null };
    const result = await runOptimisticAction(
      {
        onOptimistic: () => events.push("optimistic"),
        execute: async () => {
          events.push("execute");
          return "done";
        },
        onSuccess: () => events.push("success"),
      },
      "input",
      (next) => {
        state = next;
      },
    );
    expect(result).toEqual({ ok: true, result: "done" });
    expect(events).toEqual(["optimistic", "execute", "success"]);
    expect(state).toMatchObject({ status: "success", result: "done" });
  });

  it("rolls back and returns a discriminated error result", async () => {
    const events: string[] = [];
    let state: OptimisticActionState<never> = { status: "idle", result: null, error: null };
    const error = new Error("no");
    const result = await runOptimisticAction(
      {
        onOptimistic: () => events.push("optimistic"),
        execute: async () => {
          throw error;
        },
        rollback: () => events.push("rollback"),
        onError: () => events.push("error"),
      },
      "input",
      (next) => {
        state = next;
      },
    );
    expect(result).toEqual({ ok: false, error });
    expect(events).toEqual(["optimistic", "rollback", "error"]);
    expect(state).toMatchObject({ status: "error", error });
  });

  it("allows overlapping runs without a mutex", async () => {
    const resolvers: Array<(value: number) => void> = [];
    const execute = vi.fn(() => new Promise<number>((resolve) => resolvers.push(resolve)));
    const states: string[] = [];
    const config = { execute };
    const first = runOptimisticAction(config, 1, (state) => states.push(state.status));
    const second = runOptimisticAction(config, 2, (state) => states.push(state.status));
    resolvers[1]!(2);
    resolvers[0]!(1);
    await Promise.all([first, second]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(states.filter((status) => status === "pending")).toHaveLength(2);
  });
});
