import { expect } from "vitest";

/**
 * Canonical `invalid_input` DTO contract (D-015/ST-04).
 *
 * A 400 built from a schema parse carries `{ error: "invalid_input", fields }`
 * where `fields` is zod's `flatten()`: `formErrors: string[]` for object-level
 * problems (e.g. unrecognized keys on a strict body) and `fieldErrors`
 * mapping each offending field to its messages. Hand-rolled query guards that
 * reject before any schema exists may return the bare `{ error }` shape —
 * `fields` is optional by contract, mandatory once a parse produced one.
 *
 * `diagnostics` names the substrings that MUST appear somewhere in the fields
 * payload (e.g. `"'userId'"` for a forged key, `"scope"` for a missing field),
 * so every caller adjudicates the specific failure, never just the code.
 */
export function expectInvalidInputDto(body: unknown, diagnostics: readonly string[] = []): void {
  expect(body).toMatchObject({
    error: "invalid_input",
    fields: {
      formErrors: expect.any(Array),
      fieldErrors: expect.any(Object),
    },
  });
  const fields = (
    body as { fields: { formErrors: string[]; fieldErrors: Record<string, string[]> } }
  ).fields;
  expect(Array.isArray(fields.formErrors)).toBe(true);
  expect(typeof fields.fieldErrors).toBe("object");
  const rendered = JSON.stringify(fields);
  for (const diagnostic of diagnostics) {
    expect(rendered).toContain(diagnostic);
  }
}
