import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./dictionaries";

/**
 * 守护日文字典不混入中文残留（视觉规范草案 D-042）。
 *
 * 为什么不用「含汉字且无假名」做判据：日文界面标签大量是纯汉字词（設定 / 削除 / 保存 / 完了 / 失敗），
 * 无假名并不等于中文；实测按该判据扫描，补译完成后仍有近 400 个合法日文值被误报，只能整批进 exempt，
 * 豁免清单反而把术语表门禁对这些 key 也关掉。所以改用字形判据：汉字是否落在日文字符集内。
 *
 * 判据：`DICTIONARIES.ja` 的值含任何「不在 JIS（Shift_JIS）字符集内的汉字」即为疑似中文残留。
 * 简体中文独有字形（详 / 创 / 时 / 间 / 设 / 请 / 众 / 灵 …）从不出现在日文正文里，而日文用字（設 / 詳 / 時 / 間）
 * 全在 JIS 内；因此中文原样粘进 ja 块会被抓到，纯汉字的合法日文词不会被误伤，混有假名的半中文句子
 * （如「手动で確認」）也会被抓到。局限：简繁同形的词（如「保存」）无法区分，但它本来就是正确日文，不算缺陷。
 *
 * 字符集来源：运行时用 `TextDecoder("shift_jis")` 枚举双字节码位，不在仓库里维护字表；
 * Node 自带完整 ICU 即可用，若码位表异常偏小则直接失败，避免判据静默失效。
 *
 * 豁免：确属专名且必须保留中文字形的值，在 `glossary.json` 的 `exempt` 里登记 `dictionaries:<key>`；
 * 不要为了让测试变绿而把整批合法日文值塞进去。
 */

const EXEMPT_PREFIX = "dictionaries:";
const HAN = /[一-鿿]/;
const MIN_EXPECTED_JIS_HAN = 6000;

/** 枚举 Shift_JIS 双字节区，收集全部能解码出的汉字。 */
function buildJapaneseHanSet(): Set<string> {
  const decoder = new TextDecoder("shift_jis");
  const han = new Set<string>();
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    if (lead > 0x9f && lead < 0xe0) continue;
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      const decoded = decoder.decode(new Uint8Array([lead, trail]));
      if (decoded.length === 1 && HAN.test(decoded)) han.add(decoded);
    }
  }
  return han;
}

function readExemptKeys(): Set<string> {
  const glossary = JSON.parse(readFileSync(join(__dirname, "glossary.json"), "utf8")) as {
    exempt: string[];
  };
  const keys = new Set<string>();
  for (const entry of glossary.exempt) {
    if (entry.startsWith(EXEMPT_PREFIX)) keys.add(entry.slice(EXEMPT_PREFIX.length));
  }
  return keys;
}

describe("ja dictionary Chinese residue guard", () => {
  it("has a usable Japanese Han repertoire", () => {
    expect(buildJapaneseHanSet().size).toBeGreaterThan(MIN_EXPECTED_JIS_HAN);
  });

  it("has no value containing Han characters outside the Japanese repertoire, unless exempted", () => {
    const japaneseHan = buildJapaneseHanSet();
    const exempt = readExemptKeys();
    const suspects: string[] = [];
    for (const [key, value] of Object.entries(DICTIONARIES.ja)) {
      if (typeof value !== "string" || exempt.has(key)) continue;
      const foreign = [...value].filter((char) => HAN.test(char) && !japaneseHan.has(char));
      if (foreign.length > 0) {
        suspects.push(`${key}: ${JSON.stringify(value)}  [${[...new Set(foreign)].join("")}]`);
      }
    }
    expect(
      suspects,
      `ja 块疑似中文残留 ${suspects.length} 条（补译为日文，或专名登记 glossary.json exempt "dictionaries:<key>"）：\n${suspects.join("\n")}`,
    ).toEqual([]);
  });
});
