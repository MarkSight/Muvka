/** 使用类型前缀让日志和调试信息可读，例如 ast_、sb_、trk_。 */
export function newId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

/** 返回当前 Unix 毫秒时间戳，供共享逻辑统一读取时钟。 */
export function now(): number {
  return Date.now();
}
