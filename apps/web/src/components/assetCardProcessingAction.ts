export type AssetProcessingRequest = (
  path: string,
  options: { method: "PATCH" | "POST"; json: Record<string, unknown> },
) => Promise<unknown>;

export async function runAssetCardProcessing(
  request: AssetProcessingRequest,
  projectId: string,
  assetId: string,
  prompt?: string,
) {
  if (prompt !== undefined) {
    await request(`/api/projects/${projectId}/assets/${assetId}`, {
      method: "PATCH",
      json: { prompt },
    });
  }
  await request(`/api/projects/${projectId}/assets/generate`, {
    method: "POST",
    json: { assetIds: [assetId] },
  });
}
