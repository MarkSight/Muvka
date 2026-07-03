/** Every prompt-generation call site derives its own "does content already
 * exist" boolean from a differently-shaped field; this owns only the shared
 * generate/regenerate decision once that boolean is known. */
export function promptGenerationMode(hasExisting: boolean): "generate" | "regenerate" {
  return hasExisting ? "regenerate" : "generate";
}

/** Only asks for confirmation when a prompt would actually be overwritten. */
export async function confirmRegenerate(
  hasExisting: boolean,
  confirmFn: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (!hasExisting) return true;
  return await confirmFn();
}
