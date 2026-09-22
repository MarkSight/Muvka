"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  type ConnectionKind,
  CreatePersonalProviderBodySchema,
  type PersonalProviderDefinitionInput,
  transportAllowsKind,
} from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";

/**
 * D-001 / D-002 presentation owner for the classified connection view.
 *
 * This module holds the DERIVATION the UI needs and nothing else, so the
 * classification rules are testable without a DOM:
 *  - which category a connection belongs to (declared models + the transport
 *    matrix — never a brand-name guess, never "the test passed");
 *  - the per-category counts D-001 shows (configured connections, NOT models);
 *  - the search/status filters, including that clearing a filter restores the
 *    CURRENT category and never leaks another one's rows;
 *  - the add-drawer draft state machine: category context is preserved across
 *    the steps, and a draft that is not yet saveable is explained rather than
 *    silently disabled.
 *
 * The React components below consume these functions; the D-009 branch
 * acceptance test drives them directly.
 */

export interface ConnectionDefinitionDto {
  id: string;
  name: string;
  description: string;
  transport: string;
  origin: "builtin" | "personal";
  /** Categories the user selected when registering the connection. */
  capabilities: ConnectionKind[];
  /** Categories that actually have a model on a legal transport. */
  offeredKindList: ConnectionKind[];
  /** Declared model ids per category. */
  modelsByKind?: Partial<Record<ConnectionKind, string[]>>;
  revision: number | null;
  requestId: string | null;
}

export interface ConnectionConfigDto {
  providerId: string;
  enabled: boolean;
  setKeys: string[];
  inputValues: Record<string, string>;
  lastTestOk: boolean | null;
  lastTestAt?: number | null;
  enabledModels: string[];
}

export interface ConnectionsResponse {
  providers: { id: string; name: string; description: string }[];
  definitions?: ConnectionDefinitionDto[];
  configs: ConnectionConfigDto[];
}

/** One row in the "我的连接" list, already classified and annotated. */
export interface ConnectionCard {
  id: string;
  name: string;
  description: string;
  origin: "builtin" | "personal";
  configured: boolean;
  enabled: boolean;
  /** null = never tested. */
  testOk: boolean | null;
  /** Categories declared for this connection (drives "待添加模型"). */
  capabilities: ConnectionKind[];
  /** Model count for the category currently being viewed. */
  modelCountInCurrentKind: number;
  /** Ids of the models declared for the current category. */
  modelsInCurrentKind: string[];
  /** The connection declares this category but has no model for it yet. */
  isDraftForCurrentKind: boolean;
  /** Address with no credentials; full value stays in the edit form (D-001). */
  hostLabel: string;
}

/** Categories this definition serves, per the shared D-002 matrix. */
export function categoriesForDefinition(def: ConnectionDefinitionDto): ConnectionKind[] {
  const declared = def.capabilities.length > 0 ? def.capabilities : def.offeredKindList;
  return CONNECTION_KINDS.filter((kind) => declared.includes(kind));
}

/**
 * `host:port` of a saved base URL — credentials and path never appear on a
 * card (D-001: "地址只显示无凭证的主机名").
 */
export function connectionHostLabel(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  try {
    const url = new URL(baseUrl);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return "";
  }
}

export function buildConnectionCards(
  data: ConnectionsResponse,
  kind: ConnectionKind,
): ConnectionCard[] {
  const definitionById = new Map((data.definitions ?? []).map((def) => [def.id, def]));
  const configByProvider = new Map(data.configs.map((config) => [config.providerId, config]));
  const cards: ConnectionCard[] = [];

  for (const provider of data.providers) {
    const def = definitionById.get(provider.id);
    if (!def) continue;
    const categories = categoriesForDefinition(def);
    // The card belongs to a category when the connection CLAIMS it — a claimed
    // category with no model yet still shows, as "待添加模型" (D-002).
    if (!categories.includes(kind)) continue;

    const config = configByProvider.get(provider.id);
    const declaredForKind = def.offeredKindList.includes(kind);
    const modelsInCurrentKind = declaredForKind ? (def.modelsByKind?.[kind] ?? []) : [];
    cards.push({
      id: def.id,
      name: def.name,
      description: def.description,
      origin: def.origin,
      configured: Boolean(config),
      enabled: config?.enabled ?? false,
      testOk: config?.lastTestOk ?? null,
      capabilities: categories,
      modelCountInCurrentKind: modelsInCurrentKind.length,
      modelsInCurrentKind,
      isDraftForCurrentKind: modelsInCurrentKind.length === 0,
      hostLabel: connectionHostLabel(config?.inputValues.baseUrl),
    });
  }

  // Configured connections first, then enabled ones, then by name: the list
  // reads as "mine, working" before "available".
  return cards.sort((left, right) => {
    if (left.configured !== right.configured) return left.configured ? -1 : 1;
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

export type ConnectionStatusFilter = "all" | "configured" | "enabled";

/**
 * Search + status filter for the CURRENT category only. The category filter is
 * applied first and is never widened by a search term, so a match from another
 * category cannot appear (D-001/D-009).
 */
export function filterConnectionCards(
  cards: readonly ConnectionCard[],
  input: { kind: ConnectionKind; search: string; status: ConnectionStatusFilter },
): ConnectionCard[] {
  const term = input.search.trim().toLowerCase();
  return cards.filter((card) => {
    if (input.status === "configured" && !card.configured) return false;
    if (input.status === "enabled" && !card.enabled) return false;
    if (!term) return true;
    if (card.name.toLowerCase().includes(term)) return true;
    if (card.description.toLowerCase().includes(term)) return true;
    if (card.id.toLowerCase().includes(term)) return true;
    return card.modelsInCurrentKind.some((model) => model.toLowerCase().includes(term));
  });
}

/** Per-category counts for the tab strip (configured connections, not models). */
export function connectionCountsByKind(data: ConnectionsResponse): Record<ConnectionKind, number> {
  const counts = Object.fromEntries(CONNECTION_KINDS.map((kind) => [kind, 0])) as Record<
    ConnectionKind,
    number
  >;
  const configured = new Set(data.configs.map((config) => config.providerId));
  for (const def of data.definitions ?? []) {
    if (!configured.has(def.id)) continue;
    for (const kind of categoriesForDefinition(def)) counts[kind] += 1;
  }
  return counts;
}

/* ── add / edit drawer draft (D-003) ───────────────────────────────────── */

export interface ConnectionDraft {
  /** The category the drawer was opened from — preserved across steps. */
  kind: ConnectionKind;
  name: string;
  capabilities: ConnectionKind[];
  transport: string;
  baseUrl: string;
  apiKey: string;
  /** Model ids entered by hand when discovery is unsupported. */
  manualModels: { kind: ConnectionKind; modelName: string }[];
  /** Set once the shape is legal; the requestId is the retry key (D-006). */
  requestId: string;
}

/** Category contexts a transport may serve — the drawer only offers these. */
export function selectableCapabilities(transport: string): ConnectionKind[] {
  return CONNECTION_KINDS.filter((kind) => transportAllowsKind(transport as never, kind));
}

export function toDefinitionInput(draft: ConnectionDraft): PersonalProviderDefinitionInput | null {
  const parsed = definitionInputSchema.safeParse({
    name: draft.name,
    description: "",
    capabilities: draft.capabilities,
    transport: draft.transport,
    models: draft.manualModels,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Why the draft cannot be saved yet, or null when it can. Explaining the
 * missing piece is D-003's "草稿不完整解释缺项" — the save button is never
 * disabled with no reason.
 */
export function draftBlockReason(draft: ConnectionDraft): string | null {
  if (draft.name.trim().length === 0) return "name_required";
  if (draft.capabilities.length === 0) return "capabilities_required";
  if (!draft.transport) return "transport_required";
  if (draft.baseUrl.trim().length === 0) return "base_url_required";
  const contradictory = draft.capabilities.filter(
    (kind) => !transportAllowsKind(draft.transport as never, kind),
  );
  if (contradictory.length > 0) return "transport_kind_mismatch";
  return null;
}

/** A model id already claimed by another of this user's connections. */
export function findDuplicateModel(
  draft: ConnectionDraft,
  existing: readonly { providerId: string; kind: ConnectionKind; modelName: string }[],
): { kind: ConnectionKind; modelName: string } | null {
  for (const model of draft.manualModels) {
    const clash = existing.find(
      (row) => row.modelName === model.modelName && row.kind !== model.kind,
    );
    if (clash) return { kind: clash.kind, modelName: clash.modelName };
  }
  return null;
}

/** Stable empty draft for a category, so switching kinds never inherits state. */
export function emptyDraft(kind: ConnectionKind, transport: string): ConnectionDraft {
  return {
    kind,
    name: "",
    capabilities: [kind],
    transport,
    baseUrl: "",
    apiKey: "",
    manualModels: [],
    requestId: newRequestId(),
  };
}

function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

/** Reuses the shared create-body schema so the form cannot drift from the API. */
const definitionInputSchema = CreatePersonalProviderBodySchema.shape.definition;

/** Query hook shared by the classified view. */
export function useConnectionsQuery(scope: "user" | "system") {
  const apiBase = scope === "user" ? "/api/me/providers" : "/api/providers";
  return useQuery({
    queryKey: ["connections-classified", scope],
    queryFn: () => api<ConnectionsResponse>(apiBase),
  });
}

/** Category labels keep the stable key as the value and localize the label. */
export function connectionKindLabel(kind: ConnectionKind, t: (key: string) => string): string {
  return t(`connectionKind_${kind}`);
}

export function useConnectionKindLabels() {
  const { t } = useI18n();
  return (kind: ConnectionKind) => connectionKindLabel(kind, (key) => (t as never)[key] ?? key);
}
