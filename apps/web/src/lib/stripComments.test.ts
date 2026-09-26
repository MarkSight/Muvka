import { beforeAll, describe, expect, it } from "vitest";
import { stripComments } from "./stripComments";

const TSX = `
import { readFileSync } from "node:fs";
// 这是一条中文注释，应当被剥掉
const pageSource = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
/* 块注释里的中文「也不该命中」 */
const label = "硬编码中文文案";
const re = /[\\u4e00-\\u9fff]/;
const ratio = total / count / 2;
const tpl = \`模板 \${label} 里的斜杠 // 不是注释\`;
`;

let out = "";

beforeAll(() => {
  out = stripComments(TSX);
});

describe("stripComments", () => {
  it("移除行注释与块注释", () => {
    expect(out).not.toContain("应当被剥掉");
    expect(out).not.toContain("也不该命中");
  });

  it("保留字符串字面量里的中文（断言要查的正是这个）", () => {
    expect(out).toContain("硬编码中文文案");
  });

  it("保留模板字符串与其中的斜杠", () => {
    expect(out).toContain("模板 ${label} 里的斜杠 // 不是注释");
  });

  it("保留正则字面量与除法", () => {
    expect(out).toContain("[\\u4e00-\\u9fff]");
    expect(out).toContain("total / count / 2");
  });

  it("剥离后行号与长度不变", () => {
    expect(out.length).toBe(TSX.length);
    expect(out.split("\n").length).toBe(TSX.split("\n").length);
  });

  it("剥掉注释后不再命中 CJK 正则，但含中文文案时仍命中", () => {
    const commentsOnly = stripComments("// 只有中文注释\nconst a = 1;\n");
    expect(commentsOnly).not.toMatch(/[\u4e00-\u9fff]/);
    const withLiteral = stripComments(`const a = "中文";\n`);
    expect(withLiteral).toMatch(/[\u4e00-\u9fff]/);
  });
});
