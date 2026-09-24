"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  CONNECTION_MAX_MODELS,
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

/**
 * The full definition row the GET returns; only the fields the view renders
 * are typed. `inputs` drives the manage panel's URL/key form.
 */
export interface ConnectionProviderDto {
  id: string;
  name: string;
  description: string;
  inputs?: {
    key: string;
    type?: string;
    label?: string;
    placeholder?: string;
    required?: boolean;
    /** Definition-owned value (the official endpoint) — never rendered for editing. */
    fixed?: boolean;
  }[];
  /**
   * The GET route returns the full definition rows, so the protocol and the
   * declared endpoint travel with the provider — the add-template picker
   * prefills the form from them without a second request.
   */
  transport?: string;
  endpoints?: {
    baseUrl?: string;
    submitPath?: string;
    pollPath?: string;
    authHeader?: string;
    authPrefix?: string;
  };
  models?: {
    kind: string;
    modelName: string;
    name?: string;
    /** Per-model protocol override; absent means "inherit the provider's". */
    transport?: string;
    /** Video-only prompt dialect. */
    promptFormat?: string;
  }[];
}

/**
 * One model a connection DECLARES, normalized for an edit round-trip. This is
 * the authoritative list for a personal connection: its models are what the
 * owner registered, never what a remote endpoint happened to advertise.
 */
export interface DeclaredConnectionModel {
  kind: ConnectionKind;
  modelName: string;
  name: string;
  transport?: string;
  promptFormat?: string;
}

/** Endpoint overrides a definition declares; preserved verbatim on every edit. */
export interface ConnectionEndpointOverrides {
  submitPath: string;
  pollPath: string;
  authHeader: string;
  authPrefix: string;
}

/** A declared input beyond the base URL / API key pair (D-003 advanced). */
export interface ConnectionExtraInput {
  key: string;
  label: string;
  type: string;
  required: boolean;
  placeholder: string;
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
  providers: ConnectionProviderDto[];
  definitions?: ConnectionDefinitionDto[];
  configs: ConnectionConfigDto[];
}

/**
 * One blocking reference from the delete route's 409 body (`provider_in_use`)
 * — mirrors the server's ProviderReference summary (D-006) so the list can
 * show WHAT still points at the connection instead of a bare "in use".
 */
export interface ConnectionReferenceDto {
  kind: "default_model" | "project_binding" | "active_task" | "external_file";
  label: string;
  href: string | null;
  id: string;
  scope: "user" | "system";
}

/** Body the delete route answers with when the connection is still in use. */
export interface DeleteBlockedBody {
  error: "provider_in_use";
  references: ConnectionReferenceDto[];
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
  /**
   * Bare-name whitelist of enabled models on this connection. An EMPTY list
   * means every declared model is enabled — the legacy semantic
   * `ProviderRegistry.enabledModels` serves generation with, so a per-model
   * switch must derive its state from the same rule.
   */
  enabledModels: string[];
  /** Categories declared for this connection (drives "待添加模型"). */
  capabilities: ConnectionKind[];
  /** Provider-level protocol (the definition's transport). */
  transport: string;
  /**
   * Official endpoint this row would prefill into the add form when used as a
   * template — the definition's declared base URL, else its URL placeholder.
   */
  defaultBaseUrl: string;
  /** Ids of the models declared for the current category. */
  modelsInCurrentKind: string[];
  /**
   * EVERY model the definition declares, across all categories. This — not
   * `modelsInCurrentKind` — is the base a personal edit rebuilds from: sending
   * only the current category's models would silently delete the connection's
   * models for the other categories.
   */
  declaredModels: DeclaredConnectionModel[];
  /** Endpoint overrides the definition declares; preserved on every edit. */
  endpoints: ConnectionEndpointOverrides;
  /** Declared inputs beyond baseUrl/apiKey; preserved on every edit. */
  extraInputs: ConnectionExtraInput[];
  /**
   * Optimistic-lock counter for a personal definition (null for built-ins).
   * Every definition edit must name it, so a concurrent edit answers 409
   * instead of being silently overwritten.
   */
  revision: number | null;
  /** The connection declares this category but has no model for it yet. */
  isDraftForCurrentKind: boolean;
  /** Address with no credentials; full value stays in the edit form (D-001). */
  hostLabel: string;
  /**
   * Declared URL/key inputs — the manage panel renders exactly these fields,
   * so an undeclared key can never be submitted (the API rejects it).
   * `fixed` inputs (a built-in vendor's official base URL) are omitted from
   * the form and from every submission.
   */
  inputs: { key: string; type: string; label?: string; required: boolean; fixed: boolean }[];
  /** Masked saved values: URLs echo verbatim, password fields echo the mask. */
  inputValues: Record<string, string>;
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

/**
 * The endpoint an add-template prefills: the definition's DECLARED base URL
 * only. Input placeholders are deliberately ignored — "https://api.example.com/v1"
 * is a URL-shaped fake, and no template may prefill it as a vendor endpoint.
 */
export function providerDefaultBaseUrl(provider: ConnectionProviderDto): string {
  return provider.endpoints?.baseUrl?.trim() ?? "";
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
      enabledModels: config?.enabledModels ?? [],
      capabilities: categories,
      transport: def.transport,
      defaultBaseUrl: providerDefaultBaseUrl(provider),
      modelsInCurrentKind,
      declaredModels: declaredModelsOf(provider),
      endpoints: endpointOverridesOf(provider),
      extraInputs: extraInputsOf(provider),
      revision: def.revision,
      isDraftForCurrentKind: modelsInCurrentKind.length === 0,
      hostLabel: connectionHostLabel(config?.inputValues.baseUrl),
      inputs: (provider.inputs ?? []).map((input) => ({
        key: input.key,
        type: input.type ?? "text",
        label: input.label,
        required: input.required ?? true,
        fixed: input.fixed ?? false,
      })),
      inputValues: config?.inputValues ?? {},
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

/* ── declared models of one definition ─────────────────────────────────── */

/** The definition's declared models, normalized for an edit round-trip. */
export function declaredModelsOf(provider: ConnectionProviderDto): DeclaredConnectionModel[] {
  const out: DeclaredConnectionModel[] = [];
  for (const model of provider.models ?? []) {
    if (!(CONNECTION_KINDS as readonly string[]).includes(model.kind)) continue;
    out.push({
      kind: model.kind as ConnectionKind,
      modelName: model.modelName,
      name: model.name ?? model.modelName,
      ...(model.transport ? { transport: model.transport } : {}),
      ...(model.promptFormat ? { promptFormat: model.promptFormat } : {}),
    });
  }
  return out;
}

/**
 * Endpoint overrides of a definition, defaulted exactly like
 * `PersonalProviderDefinitionInputSchema.endpoints` so an edit that does not
 * touch them writes back the same values instead of resetting them.
 */
export function endpointOverridesOf(provider: ConnectionProviderDto): ConnectionEndpointOverrides {
  return {
    submitPath: provider.endpoints?.submitPath ?? "",
    pollPath: provider.endpoints?.pollPath ?? "",
    authHeader: provider.endpoints?.authHeader ?? "Authorization",
    authPrefix: provider.endpoints?.authPrefix ?? "Bearer ",
  };
}

/**
 * Declared inputs BEYOND the base URL / API key pair. The definition DTO is
 * the full `ProviderDef` input list, which always starts with those two — they
 * are re-declared by `personalProviderInputs` on every build, so echoing them
 * back would only risk a duplicate key.
 */
export function extraInputsOf(provider: ConnectionProviderDto): ConnectionExtraInput[] {
  return (provider.inputs ?? [])
    .filter((input) => input.key !== "baseUrl" && input.key !== "apiKey")
    .map((input) => ({
      key: input.key,
      label: input.label ?? input.key,
      type: input.type ?? "text",
      required: input.required ?? true,
      placeholder: input.placeholder ?? "",
    }));
}

/* ── personal model editing (manage panel) ─────────────────────────────── */

/** Whether `modelName` is already declared for `kind` on this connection. */
export function isModelDeclared(
  models: readonly DeclaredConnectionModel[],
  kind: ConnectionKind,
  modelName: string,
): boolean {
  const target = modelName.trim();
  return models.some((model) => model.kind === kind && model.modelName === target);
}

/**
 * The declared list with one model appended. A blank id — or one already
 * declared for THIS category — changes nothing; the caller checks
 * {@link isModelDeclared} first so it can explain why instead of looking inert.
 * The same id under a different category stays legal (D-002: it is always
 * routed together with the provider id).
 */
export function withModelAdded(
  models: readonly DeclaredConnectionModel[],
  input: { kind: ConnectionKind; modelName: string; name: string; transport?: string },
): DeclaredConnectionModel[] {
  const modelName = input.modelName.trim();
  if (!modelName || isModelDeclared(models, input.kind, modelName)) return [...models];
  return [
    ...models,
    {
      kind: input.kind,
      modelName,
      name: input.name.trim() || modelName,
      ...(input.transport ? { transport: input.transport } : {}),
    },
  ];
}

/** The declared list without `modelName` in `kind`; other categories untouched. */
export function withModelRemoved(
  models: readonly DeclaredConnectionModel[],
  kind: ConnectionKind,
  modelName: string,
): DeclaredConnectionModel[] {
  return models.filter((model) => !(model.kind === kind && model.modelName === modelName));
}

/* ── per-model enable switch (config.enabledModels) ────────────────────── */

/**
 * Whether `modelName` is enabled on this connection. `enabledModels` keeps the
 * legacy bare-name semantic `ProviderRegistry.enabledModels` serves generation
 * with: an EMPTY list means every declared model is enabled, a non-empty list
 * is the whitelist. The switch derives its state from the same rule, or it
 * would show a model as off while generation still serves it.
 */
export function isModelEnabled(enabledModels: readonly string[], modelName: string): boolean {
  return enabledModels.length === 0 || enabledModels.includes(modelName);
}

/**
 * The next `enabledModels` whitelist after toggling `modelName`, or null when
 * the toggle must not write anything: enabling a model that is already enabled
 * (including under the empty-list "all enabled" state), and disabling the LAST
 * enabled model — an empty whitelist means "all enabled", so "none" is
 * inexpressible and the caller blocks that switch instead of writing a value
 * that would flip its meaning back to "all enabled".
 */
export function nextEnabledModels(
  enabledModels: readonly string[],
  declaredModelNames: readonly string[],
  modelName: string,
  enabled: boolean,
): string[] | null {
  const onSet = enabledModels.length === 0 ? declaredModelNames : enabledModels;
  if (enabled) {
    if (enabledModels.length === 0 || enabledModels.includes(modelName)) return null;
    return [...enabledModels, modelName];
  }
  if (!onSet.includes(modelName)) return null;
  const next = onSet.filter((name) => name !== modelName);
  return next.length > 0 ? next : null;
}

/** Whether `modelName` is the connection's only enabled model — it cannot go off. */
export function isLastEnabledModel(
  enabledModels: readonly string[],
  declaredModelNames: readonly string[],
  modelName: string,
): boolean {
  const onSet = enabledModels.length === 0 ? declaredModelNames : enabledModels;
  return onSet.includes(modelName) && onSet.length === 1;
}

/**
 * The PUT body a personal connection edit must send.
 *
 * It carries the FULL definition plus the revision the editor was looking at:
 * a partial definition would delete every field it omits, and without the
 * revision a concurrent edit would be silently overwritten instead of
 * answering `revision_conflict` (D-006/D-008). Returns null when the card is
 * not an editable personal row.
 */
export function personalDefinitionUpdate(
  card: ConnectionCard,
  models: readonly DeclaredConnectionModel[],
): { expectedRevision: number; definition: PersonalProviderDefinitionInput } | null {
  if (card.origin !== "personal" || card.revision === null) return null;
  const parsed = definitionInputSchema.safeParse({
    name: card.name,
    description: card.description,
    capabilities: card.capabilities,
    transport: card.transport,
    endpoints: card.endpoints,
    inputs: card.extraInputs,
    models: models.map((model) => ({
      kind: model.kind,
      modelName: model.modelName,
      name: model.name,
      ...(model.transport ? { transport: model.transport } : {}),
      ...(model.promptFormat ? { promptFormat: model.promptFormat } : {}),
    })),
  });
  return parsed.success ? { expectedRevision: card.revision, definition: parsed.data } : null;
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

/** Stable empty draft for a category, so switching kinds never inherits state.
 *  `models` seeds the textarea when the draft opens from an add-template. */
export function emptyDraft(
  kind: ConnectionKind,
  transport: string,
  models: readonly { kind: ConnectionKind; modelName: string }[] = [],
): ConnectionDraft {
  return {
    kind,
    name: "",
    capabilities: [kind],
    transport,
    baseUrl: "",
    apiKey: "",
    manualModels: models.map((model) => ({ ...model })),
    requestId: newRequestId(),
  };
}

/**
 * The add form's model list is a textarea, one model id per line (ZCode's
 * provider form). Parsing lives here so trimming, deduplication and the
 * 200-model ceiling are testable without a DOM: an id repeated on two lines
 * is one model, and whitespace-only lines vanish.
 */
export function parseModelLines(
  text: string,
  kind: ConnectionKind,
): { kind: ConnectionKind; modelName: string }[] {
  const seen = new Set<string>();
  const out: { kind: ConnectionKind; modelName: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const modelName = raw.trim();
    if (!modelName || seen.has(modelName)) continue;
    seen.add(modelName);
    out.push({ kind, modelName });
    if (out.length >= CONNECTION_MAX_MODELS) break;
  }
  return out;
}

function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

/** Reuses the shared create-body schema so the form cannot drift from the API. */
const definitionInputSchema = CreatePersonalProviderBodySchema.shape.definition;

/** Query hook shared by the classified view (single personal scope). */
export function useConnectionsQuery() {
  return useQuery({
    queryKey: ["connections-classified", "user"],
    queryFn: () => api<ConnectionsResponse>("/api/me/providers"),
  });
}

/** Category labels keep the stable key as the value and localize the label. */
export function connectionKindLabel(kind: ConnectionKind, t: (key: string) => string): string {
  return t(`connectionKind_${kind}`);
}

/** Protocol names get localized labels; the raw id is the stable fallback. */
export function transportLabel(transport: string, t: (key: string) => string): string {
  return t(`connectionsTransport_${transport}`);
}

export function useConnectionKindLabels() {
  const { t } = useI18n();
  return (kind: ConnectionKind) => connectionKindLabel(kind, (key) => (t as never)[key] ?? key);
}
