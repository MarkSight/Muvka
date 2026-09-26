/**
 * 递归排序对象键后再序列化 JSON，供需要稳定指纹的共享逻辑使用。
 *
 * 数组元素顺序不变，其余值遵循 `JSON.stringify` 语义。循环引用仍会抛出 `RangeError`。
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

/**
 * 为仍使用 `stableStringify` 名称的调用方保留入口，排序及序列化行为与 canonical 实现一致。
 */
export const stableStringify: typeof canonicalJsonStringify = canonicalJsonStringify;

/** 递归处理数组元素和对象属性；基础值原样交给 `JSON.stringify`。 */
function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalJsonValue(child)]),
  );
}
