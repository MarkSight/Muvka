/**
 * `invalid_input` DTO 的统一契约（D-015/ST-04），供各路由测试断言 400 响应形状。
 *
 * schema 解析失败产出的 400 是 `{ error: "invalid_input", fields }`：`fields` 是 zod 的 `flatten()`，
 * `formErrors` 放对象级问题（例如 strict body 上的未知键），`fieldErrors` 把每个出问题的字段映射到
 * 消息数组。手写的 query 守卫在任何 schema 之前就拒绝时可以只返回 `{ error }`——`fields` 按契约可选，
 * 但只要有一次解析产出过就是必需。
 *
 * `diagnostics` 列出必须出现在 fields 载荷里的子串（伪造键的 `userId`、缺字段的 `scope`），
 * 让调用方断言到具体失败点，而不是只看 code。
 */

import { expect } from "vitest";

/**
 * 断言 400 响应体符合上面的契约，并逐条检查 `diagnostics` 子串是否出现在 `fields` 的 JSON 里。
 *
 * 用 `toMatchObject` 只校验必需形状，允许响应带额外字段。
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
