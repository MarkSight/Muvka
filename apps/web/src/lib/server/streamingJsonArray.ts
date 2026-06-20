import type { z } from "zod";

/**
 * Incremental JSON-array reader for streaming LLM output. You `feed()` it text
 * deltas (cumulative content arrives chunk by chunk); each call returns the
 * top-level array *objects* that became syntactically complete since the last
 * feed and passed the element schema. This powers "reveal validated rows
 * one-by-one" without waiting for the whole array.
 *
 * It is intentionally lenient and best-effort: leading prose / ```json fences
 * before the opening `[` are skipped, brace counting respects string literals
 * and escapes, and a slice that does not parse or validate is silently dropped.
 * The authoritative parse still happens at the end via
 * {@link parseJsonArrayWithSchema} — this is only live UI feedback.
 */
export function createJsonArrayStreamer<T>(schema: z.ZodType<T>) {
  let buf = "";
  let cursor = 0;
  let started = false;
  let depth = 0; // object-brace nesting depth
  let inString = false;
  let escaped = false;
  let objStart = -1; // index of the current top-level object's opening brace

  return {
    /** Append a delta; return newly-completed, schema-valid array elements. */
    feed(delta: string): T[] {
      if (!delta) return [];
      buf += delta;
      const out: T[] = [];
      for (; cursor < buf.length; cursor++) {
        const ch = buf[cursor];
        if (!started) {
          if (ch === "[") started = true;
          continue;
        }
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          if (depth === 0) objStart = cursor;
          depth++;
        } else if (ch === "}") {
          if (depth > 0) depth--;
          if (depth === 0 && objStart >= 0) {
            const slice = buf.slice(objStart, cursor + 1);
            objStart = -1;
            const element = tryParseElement(slice, schema);
            if (element !== undefined) out.push(element);
          }
        }
      }
      return out;
    },
  };
}

function tryParseElement<T>(slice: string, schema: z.ZodType<T>): T | undefined {
  let value: unknown;
  try {
    value = JSON.parse(slice);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
