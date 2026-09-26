/**
 * 提及（@）的解析反馈：把一段文本里的 `@` 提及逐个判成「命中已知实体」或「没认出来」，供输入框显示 chip。
 *
 * 数据通道：`MentionTextarea` 的受控文本 + 资产目录 → 本模块 → 输入框下方的命中/未命中提示。
 * 边界：只做文本解析，不改进文本、不写任何状态；命中的 `entityId` 由调用方自己回写业务字段。
 * token 边界与 `MentionTextarea` 对齐：提及在行首或空白之后开始，到空白或 `]` 结束，比较大小写不敏感；
 * 但两处正则并非逐字相同——本模块的裸提及不限长、也允许含 `[`，`MentionTextarea` 则限 20 字符且排除 `[`，
 * 残缺写法（如 `@[foo`）两边结论会不同。
 * 不变量：`start`/`end` 是输入文本的字符下标，左闭右开；未命中的提及原样留在 `unrecognized` 里，
 * 由 UI 提示用户改，不在这里悄悄丢掉。
 */

/** 可被提及的实体；比对人名与别名，比对前各自 trim 并转小写。 */
export interface MentionEntity {
  id: string;
  name: string;
  aliases: string[];
}

/** 命中的提及：`label` 是用户写的名字，`entityId` 是它对应的实体。 */
export interface RecognizedMention {
  /** 提及起始下标，指向 `@` 本身。 */
  start: number;
  /** 提及结束下标（不含），已在 `@token` 之后。 */
  end: number;
  entityId: string;
  label: string;
}

/** 没认出来的提及，保留原文以便提示。 */
export interface UnrecognizedMention {
  start: number;
  end: number;
  /** 含 `@` 的原始写法。 */
  text: string;
}

/** 一次解析的完整结果；两个数组都按文本出现顺序，且互不重叠。 */
export interface MentionResolutionFeedback {
  recognized: RecognizedMention[];
  unrecognized: UnrecognizedMention[];
}

// 与 MentionTextarea 保持同一套 token 边界：提及在行首或空白之后开始，到空白或 `]` 结束。
// 前导空白被捕获组吃掉，所以 `start` 要加上它的长度才指向 `@`。
const MENTION_RE = /(^|\s)@(\[[^\]]+\]|[^\s\]]+)/g;

/**
 * 扫一遍文本，把每个提及按已知实体分类。
 *
 * 空文本、孤立的 `@`、邮箱里的 `@`（前面不是空白）都不产出条目；同一个名字出现多次会各算一条。
 * 结构化写法 `@[asset:Hero]` 取括号里的 token 作 label（可能是 id 也可能是名字，两种都按名字比对），
 * 裸写法直接用 token。
 */
export function resolveMentionFeedback(
  text: string,
  knownEntities: MentionEntity[],
): MentionResolutionFeedback {
  const recognized: RecognizedMention[] = [];
  const unrecognized: UnrecognizedMention[] = [];

  for (const match of text.matchAll(MENTION_RE)) {
    const rawToken = match[2] ?? "";
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const rawMention = `@${rawToken}`;
    const label = mentionLabel(rawToken);
    const normalizedLabel = label.trim().toLocaleLowerCase();
    const entity = knownEntities.find((candidate) =>
      [candidate.name, ...candidate.aliases].some(
        (candidateLabel) => candidateLabel.trim().toLocaleLowerCase() === normalizedLabel,
      ),
    );

    if (entity) {
      recognized.push({
        start,
        end: start + rawMention.length,
        entityId: entity.id,
        label,
      });
    } else {
      unrecognized.push({ start, end: start + rawMention.length, text: rawMention });
    }
  }

  return { recognized, unrecognized };
}

/** 取出用于比对的名字：结构化写法 `@[asset:x]` 取括号里的 x，裸写法原样返回。 */
function mentionLabel(rawToken: string): string {
  const assetToken = /^\[asset:([^\]]+)\]$/i.exec(rawToken);
  return assetToken?.[1] ?? rawToken;
}
