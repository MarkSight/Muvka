/**
 * 个人连接凭证输入框的浏览器自动填充属性：字段名按 provider 加前缀，同一浏览器里不同连接的
 * 同名字段不互相串值。
 */

/**
 * 一个 provider 输入项。这里只依赖 `key`；`type`、`label`、`placeholder` 由连接表单自己解释
 * （见 `ClassifiedConnections`）。
 */
export interface ProviderInput {
  key: string;
}

/**
 * 生成可直接展开到 `<input>` 上的自动填充与拼写属性。
 *
 * `name` 取 `${providerId}-${input.key}`：同一 provider 内稳定、跨 provider 不同，浏览器按它分槽存值。
 * `apiKey` 标成 `new-password`，浏览器不会用已保存的登录密码回填；其余字段 `off`，并关掉自动纠正与
 * 拼写检查（URL 等不需要）。
 */
export function providerInputAttributes(providerId: string, input: ProviderInput) {
  return {
    name: `${providerId}-${input.key}`,
    autoComplete: input.key === "apiKey" ? "new-password" : "off",
    autoCorrect: "off" as const,
    spellCheck: false,
  };
}
