/** Explicit no-work result shared with the director-plan and derive-assets skills. */
export const DERIVED_ASSETS_NONE_DECLARATION = "无需衍生资产";

export function planDeclaresNoVariants(content: string): boolean {
  return content
    .split(/\r?\n/)
    .some(
      (line) =>
        line.trim().replace(/^[-*#>\s]+|[。！.\s*]+$/g, "") === DERIVED_ASSETS_NONE_DECLARATION,
    );
}
