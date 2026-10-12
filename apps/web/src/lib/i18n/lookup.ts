/**
 * 按运行期拼出的 key 取字典文案：枚举型词条（`soundCategory_<id>`、`soundRecipe.<名>` 等）的唯一取值入口。
 *
 * 数据通道：枚举值 → 调用方拼 key → 本函数 → 字典 `t`。词条的完整性由各自的 owner 测试对着枚举核对
 * （`voiceSoundCopy.test.ts`），所以这里缺词条时返回 null，由调用方决定回退，不在界面上露 key。
 */
import type { Dict } from "./dictionaries";

/** 取字典里的非空字符串；key 不存在或为空返回 null。 */
export function dictLookup(t: Dict, key: string): string | null {
  const value = (t as unknown as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : null;
}
