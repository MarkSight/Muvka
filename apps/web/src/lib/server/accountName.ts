/** Authentication and rate limits must identify the same account. */
export function normalizedAccountName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}
