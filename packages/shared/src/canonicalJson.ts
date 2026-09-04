/**
 * Recursively orders object keys before JSON serialization.
 *
 * Arrays retain their element order. Values otherwise keep native
 * `JSON.stringify` semantics. Circular references retain the previous
 * recursive normalizer's `RangeError` failure.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalJsonValue(child)]),
  );
}
