import {
  type AssetStructured,
  type AssetVisualSpec,
  readAssetVisualSpec,
} from "@markartland/shared";

export type VisualAssetType = AssetVisualSpec["kind"];

export interface AssetIdentityCandidate {
  id: string;
  type: string;
  name: string;
  structured?: AssetStructured;
}

export interface AssetIdentityEvidence {
  assetId: string;
  canonicalName: string;
  matchedBy: Array<{ kind: "canonical" | "alias"; value: string }>;
}

export type AssetIdentityResolution =
  | { decision: "create"; normalizedQuery: string }
  | {
      decision: "exact" | "alias";
      normalizedQuery: string;
      assetId: string;
      evidence: AssetIdentityEvidence;
    }
  | {
      decision: "ambiguous";
      normalizedQuery: string;
      candidates: AssetIdentityEvidence[];
    };

/**
 * Normalize only identity-safe differences. Deliberately no stemming, edit
 * distance, transliteration, or phonetic matching: near names require review.
 */
export function normalizeAssetIdentity(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "")
    .trim();
}

function identityNames(candidate: AssetIdentityCandidate): {
  canonicalName: string;
  canonical: string[];
  aliases: string[];
} {
  const read = readAssetVisualSpec(candidate.structured);
  const spec = read.status === "available" ? read.value : null;
  return {
    canonicalName: spec?.canonicalName ?? candidate.name,
    canonical: [...new Set([candidate.name, spec?.canonicalName].filter(Boolean) as string[])],
    aliases: spec?.aliases ?? [],
  };
}

export function resolveAssetIdentity(input: {
  type: VisualAssetType;
  name: string;
  candidates: readonly AssetIdentityCandidate[];
}): AssetIdentityResolution {
  const normalizedQuery = normalizeAssetIdentity(input.name);
  if (!normalizedQuery) return { decision: "create", normalizedQuery };

  const matches = input.candidates
    .filter((candidate) => candidate.type === input.type)
    .map((candidate): AssetIdentityEvidence | null => {
      const names = identityNames(candidate);
      const matchedBy: AssetIdentityEvidence["matchedBy"] = [];
      for (const value of names.canonical) {
        if (normalizeAssetIdentity(value) === normalizedQuery) {
          matchedBy.push({ kind: "canonical", value });
        }
      }
      for (const value of names.aliases) {
        if (normalizeAssetIdentity(value) === normalizedQuery) {
          matchedBy.push({ kind: "alias", value });
        }
      }
      return matchedBy.length > 0
        ? { assetId: candidate.id, canonicalName: names.canonicalName, matchedBy }
        : null;
    })
    .filter((match): match is AssetIdentityEvidence => match !== null)
    .sort((left, right) => left.assetId.localeCompare(right.assetId));

  if (matches.length === 0) return { decision: "create", normalizedQuery };
  if (matches.length > 1) {
    return { decision: "ambiguous", normalizedQuery, candidates: matches };
  }
  const evidence = matches[0];
  if (!evidence) return { decision: "create", normalizedQuery };
  const decision = evidence.matchedBy.some((match) => match.kind === "canonical")
    ? "exact"
    : "alias";
  return { decision, normalizedQuery, assetId: evidence.assetId, evidence };
}
