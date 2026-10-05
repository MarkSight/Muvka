/**
 * 术语表门禁（docs/dev-rules/engineering-conventions.md §5）：已裁决术语的禁用译法与禁用英文口径词
 * 不得新增；存量违规冻结在 `glossaryBaseline.json`，只减不增。
 *
 * 为什么用基线而不是一次清零：术语表引入时字典里已有同一概念多种译法（如 Asset 同时译「资产」与「素材」），
 * 按语境逐条改才正确，批量替换会改错同形异义；基线让清单可见、可逐条清偿，新增违规立即阻断。
 * 基线更新：`UPDATE_GLOSSARY_BASELINE=1` 重写，只允许下降，上涨直接抛错。
 * 守护的契约：INV-8（文案走字典与术语表）、core-product-principles §6（Global / Mainland China 口径）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMMERCE_STRINGS } from "./commerce";
import { DICTIONARIES } from "./dictionaries";
import {
  type Glossary,
  type GlossaryEntry,
  countViolations,
  findGlossaryViolations,
  validateGlossary,
} from "./glossaryRules";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = join(HERE, "glossaryBaseline.json");
// 用 fs 读而不是 import JSON：不依赖 tsconfig 的 resolveJsonModule，也避免 bundler 把术语表打进产物。
const glossary = JSON.parse(readFileSync(join(HERE, "glossary.json"), "utf8")) as Glossary;

/** 两份字典摊平成统一条目：主字典按 key 取三语，计费字典本身就是 `{ en, zh, ja }`。 */
function collectEntries(): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  for (const key of Object.keys(DICTIONARIES.en)) {
    entries.push({
      source: "dictionaries",
      key,
      values: {
        en: DICTIONARIES.en[key as keyof typeof DICTIONARIES.en],
        zh: DICTIONARIES.zh[key as keyof typeof DICTIONARIES.zh],
        ja: DICTIONARIES.ja[key as keyof typeof DICTIONARIES.ja],
      },
    });
  }
  for (const [key, value] of Object.entries(COMMERCE_STRINGS)) {
    entries.push({ source: "commerce", key, values: value });
  }
  return entries;
}

/** 读基线；文件不存在返回 `null`（首次生成时允许建立，之后只能下调）。 */
function readBaseline(): Record<string, number> | null {
  if (!existsSync(BASELINE_PATH)) return null;
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, number>;
}

describe("i18n glossary", () => {
  it("术语表结构合法：三语齐全、id 唯一、正则可编译", () => {
    expect(validateGlossary(glossary)).toEqual([]);
  });

  it("纯逻辑：whenEn 限定英文源，exempt 精确匹配，禁用口径词扫英文", () => {
    const mini: Glossary = {
      version: 1,
      locales: ["en", "zh", "ja"],
      sourceLocale: "en",
      forbiddenSourceTerms: [{ pattern: "\\boverseas\\b", reason: "用 Global" }],
      exempt: ["t:exempted:asset"],
      terms: [
        {
          id: "asset",
          status: "decided",
          en: "Asset",
          whenEn: "\\basset",
          translations: { zh: "资产", ja: "アセット" },
          forbidden: { zh: ["素材"] },
        },
        {
          id: "proposed-only",
          status: "proposed",
          en: "Clip",
          translations: { zh: "片段", ja: "クリップ" },
          forbidden: { zh: ["素材"] },
        },
      ],
    };
    const entries: GlossaryEntry[] = [
      { source: "t", key: "hit", values: { en: "New asset", zh: "新建素材", ja: "x" } },
      { source: "t", key: "otherEn", values: { en: "Raw footage", zh: "原始素材", ja: "x" } },
      { source: "t", key: "exempted", values: { en: "Asset", zh: "素材", ja: "x" } },
      { source: "t", key: "overseas", values: { en: "Overseas edition", zh: "x", ja: "x" } },
    ];
    const found = findGlossaryViolations(entries, mini).map((v) => `${v.key}/${v.termId}/${v.hit}`);
    expect(found).toEqual(["hit/asset/素材", "overseas/source:\\boverseas\\b/Overseas"]);
  });

  it("字典里的违规不超过基线，且基线没有已修复却仍挂账的条目", () => {
    const current = countViolations(findGlossaryViolations(collectEntries(), glossary));
    const existing = readBaseline();
    if (process.env.UPDATE_GLOSSARY_BASELINE === "1") {
      for (const [key, count] of Object.entries(current)) {
        if (existing && (existing[key] ?? 0) < count) {
          throw new Error(`基线只能下调：${key} 由 ${existing[key] ?? 0} 升到 ${count}`);
        }
      }
      writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`, "utf8");
      return;
    }
    const baseline = existing ?? {};
    const over = Object.entries(current)
      .filter(([key, count]) => count > (baseline[key] ?? 0))
      .map(([key, count]) => `${key}: ${count} > 基线 ${baseline[key] ?? 0}`);
    const stale = Object.keys(baseline).filter((key) => !(key in current));
    expect(over, "新增术语违规（只报事实，按语境逐条改，不批量替换）").toEqual([]);
    expect(stale, "已修复的违规仍挂在基线上，请从 glossaryBaseline.json 删除").toEqual([]);
  });
});
