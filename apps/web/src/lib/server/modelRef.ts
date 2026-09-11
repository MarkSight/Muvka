/** Leaf owner of the `providerId::modelName` model reference encoding — no
 * server-module imports, so resolution owners can share it without cycles. */
export const MODEL_REF_SEPARATOR = "::";

export function encodeModelRef(providerId: string, modelName: string): string {
  return `${providerId}${MODEL_REF_SEPARATOR}${modelName}`;
}

export function parseModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf(MODEL_REF_SEPARATOR);
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + MODEL_REF_SEPARATOR.length) || null,
  };
}
