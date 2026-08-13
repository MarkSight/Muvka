export interface MentionEntity {
  id: string;
  name: string;
  aliases: string[];
}

export interface RecognizedMention {
  start: number;
  end: number;
  entityId: string;
  label: string;
}

export interface UnrecognizedMention {
  start: number;
  end: number;
  text: string;
}

export interface MentionResolutionFeedback {
  recognized: RecognizedMention[];
  unrecognized: UnrecognizedMention[];
}

// Keep the same token boundary as MentionTextarea: a mention starts at the
// beginning or after whitespace and ends at whitespace or a closing bracket.
const MENTION_RE = /(^|\s)@(\[[^\]]+\]|[^\s\]]+)/g;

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

function mentionLabel(rawToken: string): string {
  const assetToken = /^\[asset:([^\]]+)\]$/i.exec(rawToken);
  return assetToken?.[1] ?? rawToken;
}
