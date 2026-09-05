export type AssetProcessingRequest = (
  path: string,
  options: { method: "PATCH" | "POST"; json: Record<string, unknown> },
) => Promise<unknown>;

export type AssetProcessingInput =
  /** Manual edit saved by the user: PATCH the exact typed text, then dispatch
   * without re-authoring it (the standard service must not silently rewrite
   * what the user just typed). */
  | { prompt: string; promptMode: "reuse" }
  /** No manual edit — either the first-time "generate image" action (trusts
   * whatever prompt currently exists, `promptMode: "reuse"`) or the
   * "regenerate" action (authors a fresh, standard-service-validated prompt
   * before dispatch, `promptMode: "regenerate"`). See
   * docs/designs/2026-09-05-提示词生成与媒体生成原子化.md. */
  | { prompt?: undefined; promptMode: "reuse" | "regenerate" };

export async function runAssetCardProcessing(
  request: AssetProcessingRequest,
  projectId: string,
  assetId: string,
  input: AssetProcessingInput = { promptMode: "reuse" },
) {
  if (input.prompt !== undefined) {
    await request(`/api/projects/${projectId}/assets/${assetId}`, {
      method: "PATCH",
      json: { prompt: input.prompt },
    });
  }
  await request(`/api/projects/${projectId}/assets/generate`, {
    method: "POST",
    json: { assetIds: [assetId], promptMode: input.promptMode },
  });
}
