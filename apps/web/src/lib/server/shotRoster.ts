/**
 * H3 基础档英文改写的「角色名册」：本镜出现了几个人、各是什么性别，以及对模型输出做人物名词计数校验。
 *
 * 为什么存在：样片 120 的分镜只挂了 2 个女性角色资产，文本模型却写出 `a man`；首帧才是 i2v 的人物来源，
 * 文本只负责「不添人」。所以把名册作为约束传入改写，输出按人物名词计数，超出名册即不合格。
 * 设计见 `docs/designs/2026-10-09-成片后续改进.md` D-216 / D-217。
 *
 * 纯函数、不碰数据库；名册的数据来源（资产 + `character_bios.gender`）由 `workers.ts` 装配。
 */

import { type MarkArtLandDb, characterBios } from "@markartland/db";
import { and, eq } from "drizzle-orm";

export type RosterGender = "female" | "male" | "unknown";

export interface RosterMember {
  gender: RosterGender;
}

const FEMALE_RE = /(?:^|[^a-z])(?:female|woman|women|girl|lady)(?:$|[^a-z])|女/i;
const MALE_RE = /(?:^|[^a-z])(?:male|man|men|boy|gentleman)(?:$|[^a-z])|男/i;

/** 把一段自由文本归一成单一性别；同时出现两种或都没有则 unknown（冲突不猜）。 */
function genderFromText(text: string): RosterGender {
  // `female` 含子串 `male`，先把它拿掉再判男性，避免女性被误判为冲突。
  const female = FEMALE_RE.test(text);
  const male = MALE_RE.test(text.replace(/female/gi, " "));
  if (female === male) return "unknown";
  return female ? "female" : "male";
}

/**
 * 角色性别：`character_bios.gender` 优先（显式字段），为空或无法识别才从资产描述推断。
 * bio 写了明确但冲突的值（如「男女」）时不再回退描述，直接 unknown。
 */
export function resolveRosterGender(
  bioGender: string | undefined,
  description?: string,
): RosterGender {
  const bio = (bioGender ?? "").trim();
  if (bio) {
    const fromBio = genderFromText(bio);
    if (fromBio !== "unknown") return fromBio;
    if (FEMALE_RE.test(bio) || MALE_RE.test(bio.replace(/female/gi, " "))) return "unknown";
  }
  return genderFromText(description ?? "");
}

/** 名册里每个人的英文称呼：同性别多人时加序号（the first woman / the second woman）。 */
export function rosterLabels(cast: readonly RosterMember[]): string[] {
  const noun = (gender: RosterGender) =>
    gender === "female" ? "woman" : gender === "male" ? "man" : "person";
  const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth"];
  const totals = new Map<RosterGender, number>();
  for (const member of cast) totals.set(member.gender, (totals.get(member.gender) ?? 0) + 1);
  const seen = new Map<RosterGender, number>();
  return cast.map((member) => {
    const index = seen.get(member.gender) ?? 0;
    seen.set(member.gender, index + 1);
    if ((totals.get(member.gender) ?? 0) < 2) return `the ${noun(member.gender)}`;
    return `the ${ordinals[index] ?? `${index + 1}th`} ${noun(member.gender)}`;
  });
}

/** 给 LLM 的人数约束行（D-216）。 */
export function rosterConstraintLine(cast: readonly RosterMember[]): string {
  if (cast.length === 0) return "No people in frame.";
  const labels = rosterLabels(cast).join(", ");
  return `People in frame: exactly ${cast.length} (${labels}). Refer to them only with these exact phrases and add nobody else.`;
}

/** 一段文本里的人物提及统计。 */
export interface PeopleMentions {
  female: number;
  male: number;
  /** 性别不定的单数人物名词（person / figure / someone）。 */
  neutral: number;
  /** 出现 crowd / group / people / couple / everyone 这类集合词。 */
  collective: boolean;
}

const NUMBER_WORDS: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  both: 2,
  several: 3,
  many: 3,
};
/** 序数 / 「另一个」暗示至少存在第 N 个同类。 */
const ORDINAL_WORDS: Record<string, number> = {
  second: 2,
  third: 3,
  another: 2,
  other: 2,
};

type Noun = { kind: "female" | "male" | "neutral"; plural: boolean };
const NOUNS: Record<string, Noun> = {
  woman: { kind: "female", plural: false },
  girl: { kind: "female", plural: false },
  lady: { kind: "female", plural: false },
  women: { kind: "female", plural: true },
  girls: { kind: "female", plural: true },
  ladies: { kind: "female", plural: true },
  man: { kind: "male", plural: false },
  boy: { kind: "male", plural: false },
  guy: { kind: "male", plural: false },
  gentleman: { kind: "male", plural: false },
  men: { kind: "male", plural: true },
  boys: { kind: "male", plural: true },
  guys: { kind: "male", plural: true },
  gentlemen: { kind: "male", plural: true },
  person: { kind: "neutral", plural: false },
  figure: { kind: "neutral", plural: false },
  someone: { kind: "neutral", plural: false },
  stranger: { kind: "neutral", plural: false },
  child: { kind: "neutral", plural: false },
  persons: { kind: "neutral", plural: true },
};
const COLLECTIVES = new Set([
  "people",
  "crowd",
  "group",
  "couple",
  "pair",
  "everyone",
  "everybody",
  "bystanders",
  "passersby",
  "onlookers",
]);
const FEMALE_PRONOUNS = new Set(["she", "her", "hers", "herself"]);
const MALE_PRONOUNS = new Set(["he", "him", "his", "himself"]);

/**
 * 按英文人物名词给输出里的人数计数（D-217）。规则：
 * - 单数名词计 1，复数名词计 2，前面有数词（two / three）按数词；
 * - 同一性别重复出现的名词按回指处理，取「最大值」而不是累加（the woman … the woman 仍是 1 人）；
 *   `another / the second / other` 序数词抬高到至少 2；
 * - 代词不单独加人数，但某性别没有任何名词却出现了该性别代词时，按 1 人计（他 / 她是谁）；
 * - 集合词只置 `collective`，由校验要求名册至少 2 人。
 */
export function countPeopleMentions(text: string): PeopleMentions {
  const words = text.toLowerCase().match(/[a-z']+/g) ?? [];
  const best = { female: 0, male: 0, neutral: 0 };
  let collective = false;
  let femalePronoun = false;
  let malePronoun = false;
  words.forEach((word, i) => {
    if (FEMALE_PRONOUNS.has(word)) femalePronoun = true;
    if (MALE_PRONOUNS.has(word)) malePronoun = true;
    if (COLLECTIVES.has(word)) collective = true;
    const noun = NOUNS[word];
    if (!noun) return;
    let count = noun.plural ? 2 : 1;
    // 向前找修饰语：数词 / 序数词，跨过至多两个形容词（two young women）。
    for (let back = 1; back <= 3 && i - back >= 0; back += 1) {
      const prev = words[i - back] ?? "";
      const numeric = NUMBER_WORDS[prev];
      if (numeric) {
        count = Math.max(count, numeric);
        break;
      }
      const ordinal = ORDINAL_WORDS[prev];
      if (ordinal) {
        count = Math.max(count, ordinal);
        break;
      }
    }
    best[noun.kind] = Math.max(best[noun.kind], count);
  });
  if (femalePronoun && best.female === 0) best.female = 1;
  if (malePronoun && best.male === 0) best.male = 1;
  return { ...best, collective };
}

/**
 * 输出是否超出名册。通过返回 `undefined`，否则返回给模型看的具体原因（「名册是 2 women，你写了 a man」）。
 * 规则：每性别提及数 ≤ 名册该性别数 + unknown 数；总数 ≤ 名册人数；名册 0 人时不得有任何人物；
 * 集合词要求名册 ≥ 2 人。
 */
export function rosterViolation(text: string, cast: readonly RosterMember[]): string | undefined {
  const mentions = countPeopleMentions(text);
  const count = (gender: RosterGender) => cast.filter((member) => member.gender === gender).length;
  const females = count("female");
  const males = count("male");
  const unknowns = count("unknown");
  const rosterText = cast.length === 0 ? "nobody" : rosterLabels(cast).join(" and ");
  const prefix = `the people in frame are exactly: ${rosterText}`;
  if (cast.length === 0) {
    if (mentions.female || mentions.male || mentions.neutral || mentions.collective)
      return `${prefix}; you wrote a person or people`;
    return undefined;
  }
  if (mentions.collective && cast.length < 2) return `${prefix}; you wrote a group or crowd`;
  if (mentions.female > females + unknowns) return `${prefix}; you wrote too many women or girls`;
  if (mentions.male > males + unknowns) return `${prefix}; you wrote too many men or boys`;
  if (mentions.female + mentions.male + mentions.neutral > cast.length)
    return `${prefix}; you wrote more people than that`;
  return undefined;
}

/**
 * 接地的确定性句子：只用名册称呼，不含中文、不多出人物。
 * 动作固定为自然姿态——分镜动作拍点是中文剧本文字，无法安全转成带主谓一致的英文。名册为 0 时 `The scene holds still.`。
 */
export function groundedRosterSentence(cast: readonly RosterMember[]): string {
  if (cast.length === 0) return "The scene holds still.";
  const labels = rosterLabels(cast);
  const names =
    labels.length === 1
      ? (labels[0] ?? "")
      : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  const verb = cast.length === 1 ? "holds" : "hold";
  const sentence = `${names} ${verb} a natural pose in the scene.`;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
}

/**
 * 由本镜挂接的资产装配名册：只取 `type === "character"`，性别按资产名精确匹配 `character_bios.name`，
 * 其 `gender` 为空才从资产描述推断（Q3 决议，不改 schema）。对白说话人不在挂接资产里时自然不计入。
 */
export function buildShotCast(
  db: MarkArtLandDb,
  projectId: string,
  subjects: readonly { name: string; type: string; description?: string }[],
): RosterMember[] {
  return subjects
    .filter((subject) => subject.type === "character")
    .map((subject) => {
      const bio = db
        .select({ gender: characterBios.gender })
        .from(characterBios)
        .where(and(eq(characterBios.projectId, projectId), eq(characterBios.name, subject.name)))
        .get();
      return { gender: resolveRosterGender(bio?.gender, subject.description) };
    });
}
