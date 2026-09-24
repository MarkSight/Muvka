import { describe, expect, it } from "vitest";
import { explainGenerationFailure } from "./creationFailureModel";

describe("generation failure explanations", () => {
  const cases: Array<[string, string, boolean]> = [
    [
      "creation_generation_provider_disabled: enable comfyui in Settings → Model Connections",
      "connection",
      false,
    ],
    ["local_dispatch_failed: fetch failed", "local_offline", true],
    ["ComfyUI base URL is not configured", "connection", false],
    ["workflow_binding_stale: frozen workflow cwf_1 changed since submission", "workflow", false],
    ["creation_poll_timeout: attempt a1 remote job j1 still running", "timeout", true],
    ["torch.OutOfMemoryError: CUDA out of memory", "gpu_memory", true],
    ["generation input media version is gone: mv_1", "reference_missing", false],
    ["provider_failed: input image contains sensitive content", "content_policy", false],
    [
      "Previous submission outcome is unknown; check the provider before retrying",
      "unknown_outcome",
      true,
    ],
    ["Generation cancelled", "cancelled", true],
    ["something odd happened", "generic", true],
  ];
  it.each(cases)("%s → %s", (reason, category, retryable) => {
    const explained = explainGenerationFailure(reason);
    expect(explained.category).toBe(category);
    expect(explained.retryable).toBe(retryable);
    expect(explained.messageKey).toMatch(/^creationFailure/);
  });

  it("an absent reason is a generic, retryable failure", () => {
    expect(explainGenerationFailure(null)).toMatchObject({ category: "generic", retryable: true });
  });
});
