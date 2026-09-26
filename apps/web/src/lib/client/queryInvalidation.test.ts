import { describe, expect, it, vi } from "vitest";
import { invalidateQuery, invalidateTasksQuery } from "./queryInvalidation";
import { tasksQueryKey } from "./taskQueueStore";

function fakeQueryClient() {
  return { invalidateQueries: vi.fn() };
}

describe("invalidateQuery", () => {
  it("returns a closure that invalidates the given query key", () => {
    const queryClient = fakeQueryClient();
    const invalidate = invalidateQuery(queryClient as never, ["episode-assets", "p1", "e1"]);
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
    invalidate();
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["episode-assets", "p1", "e1"],
    });
  });
});

describe("invalidateTasksQuery", () => {
  it("invalidates the project-scoped tasks query through the owner key", () => {
    const queryClient = fakeQueryClient();
    invalidateTasksQuery(queryClient as never, "p1");
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: tasksQueryKey("p1") });
  });
});
