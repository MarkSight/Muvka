import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { clearActivitiesForTest, isActivityBusy } from "./client/activity";

describe("api activity integration", () => {
  afterEach(() => {
    clearActivitiesForTest();
    vi.unstubAllGlobals();
  });

  it("marks generation requests busy until the request settles", async () => {
    let resolveFetch: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const request = api("/api/projects/p1/assets/generate", {
      method: "POST",
      json: { assetIds: ["ast_1"] },
    });

    expect(isActivityBusy("image")).toBe(true);

    resolveFetch(new Response(JSON.stringify({ taskIds: ["tsk_1"] }), { status: 200 }));
    await request;

    expect(isActivityBusy("image")).toBe(false);
  });
});
