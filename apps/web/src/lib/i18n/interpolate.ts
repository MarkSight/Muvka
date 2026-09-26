/**
 * 字典文案的占位符替换：把 `{name}` 形式的位置槽换成调用方给的值。
 *
 * 边界：只做字符串级替换，不校验替换是否成功——字典里带 `{…}` 的文案是否真的传进来、参数是否齐全，由
 * 各调用方保证（任务描述模板走 `lib/client/taskDescription.ts`）；`lib/i18n/commerce.ts` 的占位符不
 * 走这里，由那边的调用方自己替换。
 *
 * 不变量：同一 key 的三语文案占位符集合必须一致，由 `dictionaries.test.ts` 逐 key 核对，改文案时不要
 * 只改一种语言的花括号。
 */

/**
 * 用 `values` 替换模板里的 `{name}` 占位符后返回。
 *
 * 占位符语法：`{` + 标识符（`\w`，字母/数字/下划线，区分大小写）+ `}`。
 * 缺参不抛错也不删槽：找不到对应值时原样留下 `{name}`，所以界面上出现花括号说明调用方漏传参数，
 * 而不是文案写错；传空串会替换成空，传 `null`/`undefined` 与不传等效。
 * 同名占位符会全部替换，只扫描一遍，替换进去的值里再出现 `{x}` 不会被继续展开。
 * 不做复数、数字/日期/货币格式化与 HTML 转义，数值按 `String()` 的默认格式写入。
 */
export function interpolateMessage(
  template: string,
  values: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}
