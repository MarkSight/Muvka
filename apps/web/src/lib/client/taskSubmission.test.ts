import { describe, expect, it, vi } from "vitest";
import {
  failureMessage,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "./taskSubmission";

describe("task submission owner", () => {
  it("summarizes created, reused, deduped and failures", () => {
    expect(
      summarizeTaskSubmission({
        taskIds: ["a", "b"],
        createdTaskIds: ["a"],
        reusedTaskIds: ["b"],
        deduped: true,
        failures: [{ targetId: "track-1", code: "prompt_failed" }],
      }),
    ).toEqual({
      taskCount: 2,
      createdCount: 1,
      reusedCount: 1,
      deduped: true,
      failures: [{ targetId: "track-1", code: "prompt_failed" }],
      hasFailures: true,
    });
  });

  it("invalidates tasks and caller-owned query keys", () => {
    const queryClient = { invalidateQueries: vi.fn() };
    invalidateTaskSubmissionQueries(queryClient as never, "p1", [["assets", "p1"]]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["tasks", "p1"] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["assets", "p1"] });
  });

  it("maps common submission errors to visible messages", () => {
    const t = {
      errModelNotConfigured: "Model is not configured for this operation.",
      errInvalidInput: "The request is missing required input.",
      errNetwork: "Network error. Please retry.",
      operationFailed: "Operation failed.",
    } as never;
    expect(taskSubmissionErrorMessage(new Error("model_not_configured"), t)).toContain(
      "Model is not configured",
    );
    expect(taskSubmissionErrorMessage(new Error("invalid_input"), t)).toContain(
      "missing required input",
    );
    expect(taskSubmissionErrorMessage(new Error("Failed to fetch"), t)).toContain("Network error");
  });

  it.each([
    ["continuity_blocked", "errContinuityBlocked"],
    ["continuity_confirmation_required", "errContinuityRequiresConfirmation"],
    ["continuity_unavailable", "errContinuityUnavailable"],
  ] as const)("maps stable continuity code %s for thrown and batch failures", (code, key) => {
    const t = {
      errContinuityBlocked: "blocked-localized",
      errContinuityRequiresConfirmation: "confirmation-localized",
      errContinuityUnavailable: "unavailable-localized",
    } as never;
    expect(taskSubmissionErrorMessage(new Error(code), t)).toBe((t as Record<string, string>)[key]);
    expect(failureMessage({ code }, t)).toBe((t as Record<string, string>)[key]);
  });

  it("formats batch failures without exposing empty objects", () => {
    expect(failureMessage({ targetId: "track-1", code: "prompt_failed" })).toBe("prompt_failed");
    expect(failureMessage({})).toBe("Failed");
  });
});
