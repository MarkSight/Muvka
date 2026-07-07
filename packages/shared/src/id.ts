/** Prefixed ids keep logs and debugging readable: ast_…, sb_…, trk_… */
export function newId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function now(): number {
  return Date.now();
}
