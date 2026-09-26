/**
 * 资产身份判定：按名称与别名把抽取出的角色/场景/道具挂到已有资产，或判定需要新建。
 *
 * 数据通道：抽取命令（`assetCommands`、`continuityCommands`）→ 本模块 → 返回 create/exact/alias/ambiguous。
 * 边界：只做判定，不落库、不合并资产；判成 ambiguous 时由调用方交人工复核。
 * 不变量：
 *   1. 归一化只抹掉与身份无关的差异（大小写、全半角、标点、空白），不做词干化、编辑距离、
 *      音译或拼音近似——近似名一律进人工复核。
 *   2. 命中多个候选时返回 ambiguous，绝不自动挑一个。
 */

import {
  type AssetStructured,
  type AssetVisualSpec,
  readAssetVisualSpec,
} from "@markartland/shared";

/** 参与身份判定的资产类型，取值来自 visualSpec 的 kind。 */
export type VisualAssetType = AssetVisualSpec["kind"];

/** 参与判定的候选资产：id、类型、资产名与结构化数据（含 visualSpec）。 */
export interface AssetIdentityCandidate {
  id: string;
  type: string;
  name: string;
  structured?: AssetStructured;
}

/** 命中依据：`canonical` 表示命中规范名或资产名，`alias` 表示只命中别名。 */
export interface AssetIdentityEvidence {
  assetId: string;
  canonicalName: string;
  matchedBy: Array<{ kind: "canonical" | "alias"; value: string }>;
}

/**
 * 判定结果。`create` 表示没有命中、应新建（`normalizedQuery` 为归一化后的查询名，可能为空串）；
 * `exact`/`alias` 带唯一命中的资产与依据；`ambiguous` 带全部命中候选，交人工决定。
 */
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
 * 归一化只处理与身份无关的差异：NFKC、小写、去掉标点/符号/空白。
 *
 * 刻意不做词干化、编辑距离、音译或拼音匹配：近似名必须走人工复核。归一化后为空串意味着
 * 这个名字没有可用信息，调用方按「新建」处理。
 */
export function normalizeAssetIdentity(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "")
    .trim();
}

/**
 * 取出一个候选的判定名：规范名、参与规范匹配的名字集合、别名集合。
 *
 * visualSpec 可读时以它的 canonicalName 为规范名，否则退回资产行的 name（老资产可能没有
 * spec）。规范匹配集合去重后同时包含资产名与规范名——两者都可能被当成正式称呼。
 */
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

/**
 * 在同类候选里按归一化名称做身份判定。
 *
 * 只比同类型候选（角色不会匹配到场景）。命中结果按资产 id 排序，保证同名多命中时顺序稳定。
 * 命中一个时：只要有一处是规范命中就算 `exact`，仅别名命中算 `alias`；命中多个算 `ambiguous`。
 * 查询名归一化后为空、或没有候选命中，都返回 `create`。
 */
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
