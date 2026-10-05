/**
 * 术语表判定的纯逻辑：给一组三语文案条目和术语表，找出用了禁用译法或禁用英文口径词的条目。
 *
 * 数据通道：`glossary.json`（术语表）+ `dictionaries.ts` / `commerce.ts`（文案）→ `glossary.test.ts`
 * → 本模块 → 违规清单与基线比对。
 * 边界：只报告事实（哪条 key、哪个语言、命中了哪个术语的哪个禁用词、英文源是什么），**不给替换目标**——
 *   同一个中文词常对应多个英文概念，改成什么要逐条读语境决定，术语表是参考不是替换表
 *   （docs/dev-rules/engineering-conventions.md §5）。
 * 不变量：
 *   1. 只有 `status: "decided"` 的术语参与阻断；`proposed` 只统计不判违规；
 *   2. `whenEn` 存在时，只有英文源命中它才判该条目的禁用译法（避免同形异义误报）；
 *   3. `exempt` 按 `<source>:<key>` 或 `<source>:<key>:<termId>` 精确匹配，不做前缀。
 */

/** 术语表支持的语言；与 `dictionaries.ts` 的 `Locale` 同集合。 */
export type GlossaryLocale = "en" | "zh" | "ja";

/** 一条术语：`forbidden` 按语言列出不该出现的译法；`whenEn` 是限定英文源的正则（忽略大小写）。 */
export interface GlossaryTerm {
  id: string;
  status: "decided" | "proposed";
  en: string;
  translations: Partial<Record<GlossaryLocale, string>>;
  forbidden?: Partial<Record<GlossaryLocale, string[]>>;
  whenEn?: string;
  note?: string;
}

/** 术语表文件形状。`forbiddenSourceTerms` 是英文口径禁用词（如 overseas），直接扫英文源。 */
export interface Glossary {
  version: number;
  locales: GlossaryLocale[];
  sourceLocale: "en";
  forbiddenSourceTerms: { pattern: string; reason: string }[];
  exempt: string[];
  terms: GlossaryTerm[];
}

/** 一条待检查的文案：来源字典名、key、各语言取值。 */
export interface GlossaryEntry {
  source: string;
  key: string;
  values: Partial<Record<GlossaryLocale, string>>;
}

/** 一次命中：`termId` 对英文口径禁用词是 `source:<pattern>`。 */
export interface GlossaryViolation {
  source: string;
  key: string;
  locale: GlossaryLocale;
  termId: string;
  hit: string;
  en: string;
}

/** 基线键：同一 key 同一术语只记一条计数。 */
export function violationKey(v: Pick<GlossaryViolation, "source" | "key" | "termId">): string {
  return `${v.source}:${v.key}:${v.termId}`;
}

/** 术语表结构检查：返回问题列表，空数组表示合法。单独成函数好让测试逐条断言。 */
export function validateGlossary(glossary: Glossary): string[] {
  const problems: string[] = [];
  const expected: GlossaryLocale[] = ["en", "zh", "ja"];
  if (glossary.locales.join(",") !== expected.join(",")) {
    problems.push(`locales 必须是 ${expected.join(",")}，实际 ${glossary.locales.join(",")}`);
  }
  const ids = new Set<string>();
  for (const term of glossary.terms) {
    if (ids.has(term.id)) problems.push(`术语 id 重复: ${term.id}`);
    ids.add(term.id);
    if (term.status !== "decided" && term.status !== "proposed") {
      problems.push(`术语 ${term.id} 的 status 非法: ${String(term.status)}`);
    }
    for (const locale of ["zh", "ja"] as const) {
      if (!term.translations[locale]?.trim()) {
        problems.push(`术语 ${term.id} 缺 ${locale} 译法`);
      }
    }
    for (const [locale, words] of Object.entries(term.forbidden ?? {})) {
      for (const word of words ?? []) {
        if (!word.trim()) problems.push(`术语 ${term.id} 的 ${locale} 禁用词为空`);
        if (word === term.translations[locale as GlossaryLocale]) {
          problems.push(`术语 ${term.id} 的 ${locale} 禁用词与译法相同: ${word}`);
        }
      }
    }
    if (term.whenEn !== undefined) {
      try {
        new RegExp(term.whenEn, "i");
      } catch {
        problems.push(`术语 ${term.id} 的 whenEn 不是合法正则: ${term.whenEn}`);
      }
    }
  }
  for (const rule of glossary.forbiddenSourceTerms) {
    try {
      new RegExp(rule.pattern, "i");
    } catch {
      problems.push(`forbiddenSourceTerms 不是合法正则: ${rule.pattern}`);
    }
    if (!rule.reason?.trim()) problems.push(`forbiddenSourceTerms ${rule.pattern} 缺 reason`);
  }
  return problems;
}

/**
 * 找出全部违规。遍历顺序稳定（按条目顺序、术语顺序），输出可直接用于基线比对。
 */
export function findGlossaryViolations(
  entries: GlossaryEntry[],
  glossary: Glossary,
): GlossaryViolation[] {
  const exempt = new Set(glossary.exempt);
  const violations: GlossaryViolation[] = [];
  const decided = glossary.terms.filter((term) => term.status === "decided");
  const sourceRules = glossary.forbiddenSourceTerms.map((rule) => ({
    pattern: rule.pattern,
    regex: new RegExp(rule.pattern, "i"),
  }));
  for (const entry of entries) {
    const en = entry.values.en ?? "";
    if (exempt.has(`${entry.source}:${entry.key}`)) continue;
    for (const rule of sourceRules) {
      const match = rule.regex.exec(en);
      if (!match) continue;
      const termId = `source:${rule.pattern}`;
      if (exempt.has(`${entry.source}:${entry.key}:${termId}`)) continue;
      violations.push({
        source: entry.source,
        key: entry.key,
        locale: "en",
        termId,
        hit: match[0],
        en,
      });
    }
    for (const term of decided) {
      if (term.whenEn && !new RegExp(term.whenEn, "i").test(en)) continue;
      if (exempt.has(`${entry.source}:${entry.key}:${term.id}`)) continue;
      for (const [locale, words] of Object.entries(term.forbidden ?? {})) {
        const value = entry.values[locale as GlossaryLocale];
        if (!value) continue;
        const hit = (words ?? []).find((word) => value.includes(word));
        if (!hit) continue;
        violations.push({
          source: entry.source,
          key: entry.key,
          locale: locale as GlossaryLocale,
          termId: term.id,
          hit,
          en,
        });
      }
    }
  }
  return violations;
}

/** 把违规按基线键计数，便于与 `glossaryBaseline.json` 比对。 */
export function countViolations(violations: GlossaryViolation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of violations) {
    const key = violationKey(v);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
