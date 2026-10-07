import type { VideoDesc } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import {
  SHOT_ENGLISH_SYSTEM,
  buildShotEnglishUserMessage,
  composeShotEnglishDescription,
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
  soundEffects: ["车厢低鸣", "窗外城市车流声"],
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
    expect(message).toContain("身体前倾");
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
