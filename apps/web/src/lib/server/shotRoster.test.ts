import { describe, expect, it } from "vitest";
import {
  countPeopleMentions,
  groundedRosterSentence,
  resolveRosterGender,
  rosterConstraintLine,
  rosterLabels,
  rosterViolation,
} from "./shotRoster";

const f = { gender: "female" } as const;
const m = { gender: "male" } as const;
const u = { gender: "unknown" } as const;

describe("resolveRosterGender（D-216 性别来源优先级）", () => {
  it("bio 性别优先于描述", () => {
    expect(resolveRosterGender("女", "他是一个男人")).toBe("female");
    expect(resolveRosterGender("male", "a woman")).toBe("male");
    expect(resolveRosterGender("Female")).toBe("female");
  });
  it("bio 为空时从描述推断；冲突或无词为 unknown", () => {
    expect(resolveRosterGender("", "31岁的女总经理")).toBe("female");
    expect(resolveRosterGender(undefined, "a tall man")).toBe("male");
    expect(resolveRosterGender("", "男女混合的团队")).toBe("unknown");
    expect(resolveRosterGender("", "冷静克制的总经理")).toBe("unknown");
  });
  it("bio 写了冲突值时不回退描述", () => {
    expect(resolveRosterGender("男女", "她是女人")).toBe("unknown");
  });
  it("bio 写了无法识别的值（如「未知」）时回退描述", () => {
    expect(resolveRosterGender("未知", "她是女人")).toBe("female");
  });
});

describe("rosterLabels / rosterConstraintLine", () => {
  it("同性别多人加序号，单人不加", () => {
    expect(rosterLabels([f, f, m])).toEqual(["the first woman", "the second woman", "the man"]);
    expect(rosterLabels([u])).toEqual(["the person"]);
  });
  it("人数行与 0 人行", () => {
    expect(rosterConstraintLine([f, m])).toContain("exactly 2 (the woman, the man)");
    expect(rosterConstraintLine([])).toMatch(/^No people in frame./);
  });
});

describe("countPeopleMentions 计数规则", () => {
  it.each([
    ["a woman walks", { female: 1, male: 0, neutral: 0 }],
    ["The girl and the lady stand", { female: 1, male: 0, neutral: 0 }],
    ["two women talk", { female: 2, male: 0, neutral: 0 }],
    ["ladies smile", { female: 2, male: 0, neutral: 0 }],
    ["a man and a boy", { female: 0, male: 1, neutral: 0 }],
    ["two young men", { female: 0, male: 2, neutral: 0 }],
    ["a guy waits", { female: 0, male: 1, neutral: 0 }],
    ["a person stands", { female: 0, male: 0, neutral: 1 }],
    ["the woman looks up and the woman smiles", { female: 1, male: 0, neutral: 0 }],
    ["the woman meets another woman", { female: 2, male: 0, neutral: 0 }],
  ])("%s", (text, expected) => {
    expect(countPeopleMentions(text)).toMatchObject(expected);
  });
  it("代词回指已有名词，不额外加人数；无对应名词时按 1 人计", () => {
    expect(countPeopleMentions("The woman looks up as she turns")).toMatchObject({
      female: 1,
      male: 0,
    });
    expect(countPeopleMentions("The woman turns and he waits")).toMatchObject({
      female: 1,
      male: 1,
    });
  });
  it("集合词置 collective", () => {
    expect(countPeopleMentions("a crowd gathers").collective).toBe(true);
    expect(countPeopleMentions("everyone looks on").collective).toBe(true);
    expect(countPeopleMentions("the room is empty").collective).toBe(false);
  });
});

describe("rosterViolation（D-217）", () => {
  it("名册 2 女，出现 a man 不合格并写出原因", () => {
    expect(rosterViolation("A woman and a man talk.", [f, f])).toMatch(/too many men/);
  });
  it("合格输出通过", () => {
    expect(rosterViolation("The first woman hands a cup to the second woman.", [f, f])).toBe(
      undefined,
    );
    expect(rosterViolation("The woman looks out of the window.", [f, m])).toBeUndefined();
  });
  it("人数超出不合格（名册 1 人写了两个女人）", () => {
    expect(rosterViolation("Two women stand together.", [f])).toMatch(/too many women/);
  });
  it("性别 unknown 的名册成员可被任一性别名词占用", () => {
    expect(rosterViolation("A man stands by the door.", [u])).toBeUndefined();
    expect(rosterViolation("A man and a woman stand.", [u])).toMatch(/more people/);
  });
  it("名册 0 人时不得有任何人物", () => {
    expect(rosterViolation("Rain falls on an empty street.", [])).toBeUndefined();
    expect(rosterViolation("A person walks in the rain.", [])).toMatch(/nobody/);
  });
  it("集合词需要名册 ≥ 2", () => {
    expect(rosterViolation("A crowd watches.", [f])).toMatch(/group or crowd/);
    expect(rosterViolation("A couple watches.", [f, m])).toBeUndefined();
  });
  it("无关的人称代词不增加人数", () => {
    expect(rosterViolation("The woman sits as she waits.", [f])).toBeUndefined();
    expect(rosterViolation("The woman turns and he waits.", [f])).toMatch(/too many men/);
  });
});

describe("groundedRosterSentence", () => {
  it("按名册拼句，无 CJK", () => {
    expect(groundedRosterSentence([f, f])).toBe(
      "The first woman and the second woman hold a natural pose in the scene.",
    );
    expect(groundedRosterSentence([m])).toBe("The man holds a natural pose in the scene.");
    expect(groundedRosterSentence([f, m, u])).toBe(
      "The woman, the man and the person hold a natural pose in the scene.",
    );
  });
  it("名册为 0 时静止场景", () => {
    expect(groundedRosterSentence([])).toBe("The scene holds still.");
  });
});

describe("服装 / 发型锚点（D-312）", () => {
  const suited = { gender: "male", outfit: "深灰色西装、商务皮鞋", hair: "短发" } as const;

  it("人数行带上发型与服装锚点，并要求只用锚点里的服装", () => {
    const line = rosterConstraintLine([suited]);
    expect(line).toContain("深灰色西装");
    expect(line).toContain("短发");
    expect(line).toMatch(/clothing/i);
  });

  it("名册没有服装锚点：约束行要求不写任何服装", () => {
    expect(rosterConstraintLine([m])).toMatch(/do not mention any clothing/i);
  });

  it("B-312-invented-suit：名册无服装锚点时输出 suit 不合格并写出原因", () => {
    expect(rosterViolation("The older man in a grey suit looks up.", [m])).toMatch(
      /clothing.*suit/,
    );
  });

  it("西装锚点放行 suit / blazer，但不放行锚点外的 tie 与 uniform", () => {
    expect(rosterViolation("The man in a dark suit looks up.", [suited])).toBeUndefined();
    expect(rosterViolation("The man in a blazer looks up.", [suited])).toBeUndefined();
    expect(rosterViolation("The man wears a tie and looks up.", [suited])).toMatch(/tie/);
    expect(rosterViolation("The man in a uniform looks up.", [suited])).toMatch(/uniform/);
  });

  it("英文锚点同样放行；未写服装词的输出不受影响", () => {
    expect(
      rosterViolation("The woman in a red dress looks up.", [
        { gender: "female", outfit: "red dress" },
      ]),
    ).toBeUndefined();
    expect(rosterViolation("The woman looks up from the phone.", [f])).toBeUndefined();
  });

  it("dressed 之类动词形态不算服装词", () => {
    expect(rosterViolation("The woman, dressed plainly, looks up.", [f])).toBeUndefined();
  });
});

describe("无人镜头硬约束（D-312）", () => {
  it("B-312-empty-shot：约束行写明只描述环境，不得有人、身体部位或影子", () => {
    const line = rosterConstraintLine([]);
    expect(line).toContain("No people in frame.");
    expect(line).toMatch(/empty/i);
    expect(line).toMatch(/hand|silhouette/i);
  });

  it("名册 0 人时手、剪影、面孔等身体部位同样不合格", () => {
    expect(rosterViolation("A hand reaches for the door handle.", [])).toMatch(/person|body/);
    expect(rosterViolation("A silhouette crosses the hallway.", [])).toBeDefined();
    expect(rosterViolation("Rain runs down the empty corridor window.", [])).toBeUndefined();
  });
});
