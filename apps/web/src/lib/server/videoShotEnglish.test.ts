import type { VideoDesc } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import {
  SHOT_ENGLISH_SYSTEM,
  buildShotEnglishUserMessage,
  composeShotEnglishDescription,
  inspectShotActionChain,
} from "./videoShotEnglish";

// 取自真实项目的分镜行：衔接标记、箭头动作链、说话人台词都是中文。
const desc: VideoDesc = {
  visual: "镜头静定，林晚低头凝视手机，拇指悬停在键盘上方不动，眼神空洞",
  scene: "出租车后座",
  assetIds: ["ast_scene", "ast_lin"],
  shotSize: "close_up",
  cameraMovement: "static",
  characterAction: "(承接上镜:低头持手机)手机急震→林晚抬眼→压低声音开口→身体前倾",
  emotion: "失魂落魄",
  lighting: "清晨阴天漫射光",
  dialogue: [{ characterAssetId: "ast_lin", speaker: "林晚", line: "你来了", kind: "dialogue" }],
  soundEffects: [
    { text: "车厢低鸣", category: "amb.car_interior" },
    { text: "窗外城市车流声", category: "amb.city_traffic" },
  ],
};
const fact = {
  desc,
  subjects: [
    { name: "出租车后座", type: "scene" },
    {
      name: "林晚",
      type: "character",
      description: "31岁，白屿设计总经理，她习惯把情绪藏在冷静表达后。",
    },
  ],
};

describe("buildShotEnglishUserMessage", () => {
  const message = buildShotEnglishUserMessage(fact);

  it("只带可见事实：场景、可见描述、清洗后的动作拍点、表情与景别", () => {
    expect(message).toContain("出租车后座");
    expect(message).toContain("手机急震");
    expect(message).toContain("林晚抬眼");
    expect(message).toContain("失魂落魄");
    expect(message).toContain("close_up");
  });

  it("不带衔接标记、箭头、台词、说话人、「开口」类拍点与音效", () => {
    for (const leak of [
      "承接上镜",
      "→",
      "你来了",
      "压低声音开口",
      "车厢低鸣",
      "车流声",
      "Dialogue",
      "dialogue",
    ]) {
      expect(message).not.toContain(leak);
    }
  });

  it("系统指令要求只写可见内容、不写名字 / 台词 / 引号 / 声音 / 文字 / 运镜", () => {
    expect(SHOT_ENGLISH_SYSTEM).toMatch(/only what a camera can see/i);
    expect(SHOT_ENGLISH_SYSTEM).toMatch(/never .*name/i);
    expect(SHOT_ENGLISH_SYSTEM).toMatch(/no dialogue/i);
  });
});

describe("composeShotEnglishDescription", () => {
  const good =
    "The woman in the back seat of the taxi feels her phone buzz, looks up from the screen, and leans slightly forward.";

  it("返回通过校验的英文描述", async () => {
    const llm = vi.fn().mockResolvedValue(good);
    await expect(composeShotEnglishDescription(fact, llm)).resolves.toBe(good);
    expect(llm).toHaveBeenCalledTimes(1);
    expect(llm.mock.calls[0]?.[0]).toMatchObject({ system: SHOT_ENGLISH_SYSTEM });
  });

  it("去掉代码围栏与首尾空白，只取第一段", async () => {
    const llm = vi.fn().mockResolvedValue(`\`\`\`\n${good}\n\nAnother paragraph.\n\`\`\``);
    await expect(composeShotEnglishDescription(fact, llm)).resolves.toBe(good);
  });

  it("首次含中文 / 引号 / 对白动词时带着拒绝原因重试一次", async () => {
    const llm = vi.fn().mockResolvedValueOnce("林晚 looks up").mockResolvedValueOnce(good);
    await expect(composeShotEnglishDescription(fact, llm)).resolves.toBe(good);
    expect(llm).toHaveBeenCalledTimes(2);
    expect(llm.mock.calls[1]?.[0].user).toContain("rejected");
  });

  it("两次都不合格返回 undefined，由渲染器退回通用句", async () => {
    const llm = vi.fn().mockResolvedValue('She says "you came" and looks up');
    await expect(composeShotEnglishDescription(fact, llm)).resolves.toBeUndefined();
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it("模型返回空文本或调用抛错时返回 undefined，不向上传播", async () => {
    await expect(
      composeShotEnglishDescription(fact, vi.fn().mockResolvedValue("  ")),
    ).resolves.toBeUndefined();
    await expect(
      composeShotEnglishDescription(fact, vi.fn().mockRejectedValue(new Error("network"))),
    ).resolves.toBeUndefined();
  });

  it("过长的描述（超过 400 字符）作废", async () => {
    const llm = vi.fn().mockResolvedValue(`The woman ${"looks around ".repeat(60)}`);
    await expect(composeShotEnglishDescription(fact, llm)).resolves.toBeUndefined();
  });
});

describe("名册接地（D-216 / D-217）", () => {
  const twoWomen = {
    ...fact,
    cast: [{ gender: "female" as const }, { gender: "female" as const }],
  };
  const grounded = "The first woman and the second woman hold a natural pose in the scene.";

  it("B-216-no-characters：用户消息带人数约束行，0 人写 No people in frame.", () => {
    expect(buildShotEnglishUserMessage(twoWomen)).toContain(
      "exactly 2 (the first woman, the second woman)",
    );
    expect(buildShotEnglishUserMessage({ ...fact, cast: [] })).toContain("No people in frame.");
    expect(buildShotEnglishUserMessage(fact)).not.toContain("People in frame");
  });

  it("B-217-extra-man：名册 2 女、模型写 a man，带原因重试", async () => {
    const llm = vi
      .fn()
      .mockResolvedValueOnce("The woman hands a phone to a man in the taxi.")
      .mockResolvedValueOnce("The first woman hands a phone to the second woman in the taxi.");
    await expect(composeShotEnglishDescription(twoWomen, llm)).resolves.toBe(
      "The first woman hands a phone to the second woman in the taxi.",
    );
    expect(llm).toHaveBeenCalledTimes(2);
    expect(llm.mock.calls[1]?.[0].user).toMatch(/rejected.*too many men/);
  });

  it("重试仍多出人物：退回接地句子，无中文、无多余人物", async () => {
    const llm = vi.fn().mockResolvedValue("A woman and a man sit in the taxi.");
    const out = await composeShotEnglishDescription(twoWomen, llm);
    expect(out).toBe(grounded);
    expect(out).not.toMatch(/[一-鿿]/);
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it("模型调用抛错或返回空时也退回接地句子", async () => {
    await expect(
      composeShotEnglishDescription(twoWomen, vi.fn().mockRejectedValue(new Error("x"))),
    ).resolves.toBe(grounded);
    await expect(
      composeShotEnglishDescription(twoWomen, vi.fn().mockResolvedValue("")),
    ).resolves.toBe(grounded);
  });

  it("名册 0 人：写了人物被拒，最终 The scene holds still.", async () => {
    const llm = vi.fn().mockResolvedValue("A man walks through the rain.");
    await expect(composeShotEnglishDescription({ ...fact, cast: [] }, llm)).resolves.toBe(
      "The scene holds still.",
    );
  });

  it("性别 unknown 只约束人数：1 个 unknown 可以写 a man，不能写两个人", async () => {
    const one = { ...fact, cast: [{ gender: "unknown" as const }] };
    const ok = vi.fn().mockResolvedValue("A man looks out of the taxi window.");
    await expect(composeShotEnglishDescription(one, ok)).resolves.toBe(
      "A man looks out of the taxi window.",
    );
    const two = vi.fn().mockResolvedValue("A man and a woman look out of the window.");
    await expect(composeShotEnglishDescription(one, two)).resolves.toBe(
      "The person holds a natural pose in the scene.",
    );
  });

  it("合格输出一次通过", async () => {
    const llm = vi.fn().mockResolvedValue("The first woman and the second woman sit quietly.");
    await expect(composeShotEnglishDescription(twoWomen, llm)).resolves.toBe(
      "The first woman and the second woman sit quietly.",
    );
    expect(llm).toHaveBeenCalledTimes(1);
  });
});

describe("一镜一动作（D-316）", () => {
  // 可见拍点三段：手机急震 → 林晚抬眼 → 身体前倾（「开口」类被清洗掉）。
  it("B-316-truncate：拍点超过 2 段只带前 2 段，并标记被截断与丢弃数", () => {
    const message = buildShotEnglishUserMessage(fact);
    expect(message).toContain("手机急震; 林晚抬眼");
    expect(message).not.toContain("身体前倾");
    expect(inspectShotActionChain(desc)).toEqual({
      beats: ["手机急震", "林晚抬眼"],
      truncated: true,
      dropped: 1,
    });
  });

  it("不超过 2 段不标记", () => {
    const short = { ...desc, characterAction: "手机急震→林晚抬眼" };
    expect(inspectShotActionChain(short)).toEqual({
      beats: ["手机急震", "林晚抬眼"],
      truncated: false,
      dropped: 0,
    });
  });
});

describe("服装锚点与无人镜头（D-312）", () => {
  const plain = { ...fact, cast: [{ gender: "female" as const }] };

  it("B-312-invented-suit：模型自编 suit 时带原因重试，重试合格才放行", async () => {
    const llm = vi
      .fn()
      .mockResolvedValueOnce("The woman in a grey suit looks up from her phone.")
      .mockResolvedValueOnce("The woman looks up from her phone.");
    await expect(composeShotEnglishDescription(plain, llm)).resolves.toBe(
      "The woman looks up from her phone.",
    );
    expect(llm.mock.calls[1]?.[0].user).toMatch(/rejected.*clothing.*suit/);
  });

  it("名册服装锚点进入用户消息；系统指令不再用 suit 当示例", () => {
    const message = buildShotEnglishUserMessage({
      ...fact,
      cast: [{ gender: "female", outfit: "职场便装", hair: "低马尾" }],
    });
    expect(message).toContain("职场便装");
    expect(message).toContain("低马尾");
    expect(SHOT_ENGLISH_SYSTEM).not.toMatch(/suit/i);
    expect(SHOT_ENGLISH_SYSTEM).toMatch(/never invent or change clothing/i);
  });

  it("B-312-empty-shot：无人镜头不带人物动作与表情，只留环境事实", () => {
    const message = buildShotEnglishUserMessage({ ...fact, cast: [] });
    expect(message).toContain("No people in frame.");
    expect(message).not.toContain("手机急震");
    expect(message).not.toContain("失魂落魄");
    expect(message).toContain("出租车后座");
  });

  it("B-312-empty-shot：无人镜头模型补出人或手，重试仍不合格退回静止场景句", async () => {
    const llm = vi.fn().mockResolvedValue("A hand slowly turns the doorknob of the empty room.");
    await expect(composeShotEnglishDescription({ ...fact, cast: [] }, llm)).resolves.toBe(
      "The scene holds still.",
    );
    expect(llm).toHaveBeenCalledTimes(2);
  });
});
