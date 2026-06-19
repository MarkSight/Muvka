import { normalizeStoryboardInput } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { parseStoryboardTableDoc } from "./storyboardTableParse";

// The exact column layout the storyboard-table skill instructs the model to emit.
const SKILL_TABLE = `这是本集分镜表：

| 序号 | 画面描述 | 场景 | 关联资产名称 | 时长 | 景别 | 运镜 | 角色动作 | 朝向 | 空间关系 | 情绪 | 台词 | 音效 | 关联资产ID |
|----|-------------|------|----------|------|------|------|------|------|------|------|-------|-------|----------|
| 1 | 苏晚卿冷笑，居高临下看着跪地的凌玄 | 大殿 | [苏晚卿, 凌玄, 大殿] | 4 | 近景 | 静止 | (开篇)苏晚卿嘴角上扬 | 苏晚卿-3/4正面朝右 | 苏晚卿(中后)、凌玄(中前) | 冷傲轻蔑 | 苏晚卿：还有你当宝贝的青云令 | 空旷殿堂回声 | [101, 100, 300] |
| 2 | 凌玄跪地猛喷鲜血，身体前倾欲坠 | 大殿 | [凌玄, 大殿] | 3 | 中景 | 缓慢推近 | (承接上镜)凌玄胸口剧颤 | 凌玄-3/4正面朝左 | 凌玄(中前) | 痛苦绝望 | 无台词 | 喷血声 + 沉闷跪地声 | [100, 300] |
| 3 | 青云令灵纹一寸寸暗淡，玉面浮现裂痕 | 大殿 | [青云令, 大殿] | 3 | 大特写 | 静止 | (承接上镜)灵纹由亮渐灭 | — | — | 紧张压迫 | 无台词 | 细微玉石碎裂声 | [202, 300] |

以上分镜已写入。`;

describe("parseStoryboardTableDoc", () => {
  it("parses the skill's shot-table columns into structured rows", () => {
    const rows = parseStoryboardTableDoc(SKILL_TABLE);
    expect(rows).toHaveLength(3);

    const first = rows[0];
    expect(first?.visualPrompt).toContain("苏晚卿冷笑");
    expect(first?.scene).toBe("大殿");
    expect(first?.durationSec).toBe(4);
    expect(first?.shotSize).toBe("近景");
    expect(first?.cameraMovement).toBe("静止");
    expect(first?.subtitle).toContain("还有你当宝贝的青云令");
    expect(first?.videoDesc.emotion).toBe("冷傲轻蔑");
    expect(first?.videoDesc.soundEffects).toEqual(["空旷殿堂回声"]);
    expect(first?.associateAssetsIds).toEqual(["101", "100", "300"]);
    expect(first?.associateAssetsNames).toEqual(["苏晚卿", "凌玄", "大殿"]);
    // facing + spatial are folded into the action so they aren't lost.
    expect(first?.action).toContain("朝向：");
    expect(first?.action).toContain("空间关系：");
  });

  it("splits multi-source sound effects and drops em-dash placeholders", () => {
    const rows = parseStoryboardTableDoc(SKILL_TABLE);
    expect(rows[1]?.videoDesc.soundEffects).toEqual(["喷血声", "沉闷跪地声"]);
    // Row 3 has em-dash facing/spatial — they must not appear in the action.
    expect(rows[2]?.action).not.toContain("朝向：");
    expect(rows[2]?.associateAssetsIds).toEqual(["202", "300"]);
  });

  it("feeds normalizeStoryboardInput so Chinese 景别/运镜 map to enums", () => {
    const rows = parseStoryboardTableDoc(SKILL_TABLE);
    const normalized = normalizeStoryboardInput(
      { ...rows[0], associateAssetsIds: rows[0]?.associateAssetsIds } as Record<string, unknown>,
      0,
    );
    expect(normalized.durationSec).toBe(4);
    expect(normalized.videoDesc.shotSize).toBe("close_up"); // 近景
    expect(normalized.videoDesc.cameraMovement).toBe("static"); // 静止
    expect(normalized.videoDesc.emotion).toBe("冷傲轻蔑");
    expect(normalized.visualPrompt).toContain("苏晚卿冷笑");
  });

  it("returns [] for text with no shot table", () => {
    expect(parseStoryboardTableDoc("我已经把分镜写好了，请查看。")).toEqual([]);
  });

  it("ignores pipe-delimited content that is not a shot table (no 画面描述 column)", () => {
    const notATable = `| 名称 | 数量 |
|------|------|
| 苹果 | 3 |`;
    expect(parseStoryboardTableDoc(notATable)).toEqual([]);
  });
});
