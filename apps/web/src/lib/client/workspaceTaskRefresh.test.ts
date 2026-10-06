// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

const rq = vi.hoisted(() => ({
  tasks: undefined as undefined | { tasks: Array<Record<string, unknown>> },
  invalidate: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ isLoading: false, isError: false, data: rq.tasks }),
  useQueryClient: () => ({ invalidateQueries: rq.invalidate }),
}));

import { diffWorkspaceDocumentTasks, useWorkspaceTaskRefresh } from "./workspaceTaskRefresh";

const docTask = (id: string, target: string, state: string) => ({
  id,
  type: "creative_document_generation",
  state,
  payload: { target },
});

describe("workspaceTaskRefresh", () => {
  it("reports the target of a task that left the active state, ignoring other targets", () => {
    const first = diffWorkspaceDocumentTasks(new Set(), [
      docTask("t1", "skeleton", "running"),
      docTask("t2", "episode_script", "running"),
    ]);
    expect([...first.activeIds]).toEqual(["t1"]);
    const second = diffWorkspaceDocumentTasks(first.activeIds, [
      docTask("t1", "skeleton", "succeeded"),
    ]);
    expect(second.finishedTargets).toEqual(["skeleton"]);
  });

  it("refreshes both documents when a previously active task vanished from the list", () => {
    const diff = diffWorkspaceDocumentTasks(new Set(["gone"]), []);
    expect(diff.finishedTargets.sort()).toEqual(["skeleton", "strategy"]);
  });

  it("invalidates the skeleton workspace query once the skeleton task succeeds", () => {
    rq.invalidate.mockClear();
    rq.tasks = { tasks: [docTask("t1", "skeleton", "running")] };
    const { rerender } = renderHook(() => useWorkspaceTaskRefresh("prj_1"));
    expect(rq.invalidate).not.toHaveBeenCalled();
    rq.tasks = { tasks: [docTask("t1", "skeleton", "succeeded")] };
    rerender();
    expect(rq.invalidate).toHaveBeenCalledWith({ queryKey: ["workspace", "prj_1", "skeleton"] });
    expect(rq.invalidate).not.toHaveBeenCalledWith({
      queryKey: ["workspace", "prj_1", "strategy"],
    });
  });
});
