import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  PersonalProviderModelConflict,
  PersonalProviderRequestConflict,
  createPersonalProviderDefinition,
} from "@/lib/server/dataObjects/systemConfigCommands";
import {
  type ProviderDefinitionOrigin,
  visibleProviderDefinitionEntries,
} from "@/lib/server/providerDefinitions";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { and, eq, personalProviderDefinitions, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  CONNECTION_KINDS,
  type ConnectionKind,
  CreatePersonalProviderBodySchema,
  type ProviderDef,
  auditConnectionInputValues,
  buildPersonalProviderDefinition,
  connectionKindsForDefinition,
  personalProviderInputs,
  transportAllowsKind,
  validatePersonalProviderDefinition,
  validatePersonalProviderInputValues,
} from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * The signed-in user's own provider connections — never any other user's,
 * never the system tier's raw rows (that's `/api/providers/*`, admin-only).
 *
 * D-008: reads keep `providers`/`configs` for existing callers and add the
 * per-definition metadata the classified view needs (origin, capabilities,
 * revision). Writes are strict-schema validated; `userId` always comes from
 * the session and is never read from the body.
 */

interface ConnectionDefinitionDto {
  id: string;
  name: string;
  description: string;
  transport: string;
  origin: ProviderDefinitionOrigin;
  capabilities: ConnectionKind[];
  /** Categories with at least one declared model — a draft can declare more. */
  offeredKindList: ConnectionKind[];
  /** Declared model ids per category, so the view can render "待添加模型". */
  modelsByKind: Partial<Record<ConnectionKind, string[]>>;
  revision: number | null;
  requestId: string | null;
}

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();

  const entries = visibleProviderDefinitionEntries(db, userId);
  const byId = new Map(entries.map((entry) => [entry.def.id, entry]));
  const personalRows = db
    .select({
      id: personalProviderDefinitions.id,
      capabilities: personalProviderDefinitions.capabilities,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, userId))
    .all();
  const declaredById = new Map(personalRows.map((row) => [row.id, row.capabilities]));

  const definitions: ConnectionDefinitionDto[] = entries.map((entry) => {
    const declared = declaredById.get(entry.def.id);
    return {
      id: entry.def.id,
      name: entry.def.name,
      description: entry.def.description,
      transport: entry.def.transport,
      origin: entry.origin,
      capabilities: declared
        ? CONNECTION_KINDS.filter((kind) => declared.includes(kind))
        : connectionKindsForDefinition(entry.def),
      offeredKindList: connectionKindsForDefinition(entry.def),
      modelsByKind: modelsByKindForDefinition(entry.def),
      revision: entry.revision,
      requestId: entry.requestId,
    };
  });

  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.userId, userId)).all();
  const safeConfigs = configs.map((c) => {
    const def = byId.get(c.providerId)?.def ?? BUILTIN_PROVIDERS.find((p) => p.id === c.providerId);
    return {
      ...c,
      inputValues: maskedProviderInputValues(c, def),
      setKeys: providerSetKeys(c, def),
    };
  });

  return NextResponse.json({
    providers: entries.map((entry) => entry.def),
    definitions,
    configs: safeConfigs,
  });
}

/** D-008: create a personal definition + its disabled connection in one transaction. */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = CreatePersonalProviderBodySchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const validation = validatePersonalProviderDefinition(parsed.data.definition);
  if (!validation.ok) {
    const first = validation.errors[0];
    return NextResponse.json(
      {
        error: first?.code ?? "invalid_input",
        message: first?.message ?? "",
        fields: validation.errors,
      },
      { status: 400 },
    );
  }

  // Build the runtime definition against the declared inputs so the SAME
  // closed input schema the built-in connections use validates the submission.
  const profile = {
    inputs: personalProviderInputs(parsed.data.definition),
    models: parsed.data.definition.models,
  };
  const values = validatePersonalProviderInputValues(profile, parsed.data.inputValues);
  if (!values.ok) {
    return NextResponse.json(
      { error: "invalid_input", fields: values.error.flatten() },
      { status: 400 },
    );
  }

  // Naming the two mis-fills that produce a misleading vendor 401/404 (a URL in
  // the API key field, or a base URL that already contains the submit path) is
  // returned WITH the created connection, not as a rejection: the connection is
  // legitimately saved, but the card can now explain why its test will fail
  // instead of showing a bare "credentials rejected".
  const inputAdvice = auditConnectionInputValues(parsed.data.definition, parsed.data.inputValues);

  const { db } = serverContext();
  try {
    const result = createPersonalProviderDefinition(db, {
      userId,
      requestId: parsed.data.requestId,
      definition: buildPersonalProviderDefinition(parsed.data.definition, "personal_pending"),
      capabilities: parsed.data.definition.capabilities,
      inputValues: parsed.data.inputValues,
      enabled: parsed.data.enabled,
    });
    // The stored definition carries the real server-generated id; return that
    // concrete definition so the client never has to guess it.
    const stored = db
      .select({
        definition: personalProviderDefinitions.definition,
        capabilities: personalProviderDefinitions.capabilities,
      })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, result.providerId))
      .get();
    const config = db
      .select()
      .from(providerConfigs)
      .where(
        and(eq(providerConfigs.providerId, result.providerId), eq(providerConfigs.userId, userId)),
      )
      .get();
    const definition = buildPersonalProviderDefinition(parsed.data.definition, result.providerId);
    return NextResponse.json(
      {
        provider: definition,
        enabled: config?.enabled ?? false,
        capabilities: stored?.capabilities ?? parsed.data.definition.capabilities,
        revision: result.revision,
        reused: result.reused,
        ...(inputAdvice.length > 0 ? { inputAdvice } : {}),
        config: config
          ? {
              ...config,
              inputValues: maskedProviderInputValues(config, definition),
              setKeys: providerSetKeys(config, definition),
            }
          : null,
      },
      // A retry of the same form returns the original row with 200; a genuine
      // first creation answers 201.
      { status: result.reused ? 200 : 201 },
    );
  } catch (error) {
    if (error instanceof PersonalProviderRequestConflict) {
      return NextResponse.json(
        { error: "request_conflict", providerId: error.providerId },
        { status: 409 },
      );
    }
    if (error instanceof PersonalProviderModelConflict) {
      // Reusing a model id across two categories of this user's connections
      // would make a bare-name reference ambiguous (D-002).
      return NextResponse.json(
        {
          error: "provider_in_use",
          message: `${error.modelName} is already declared for ${error.kind} by another connection`,
          providerId: error.providerId,
        },
        { status: 409 },
      );
    }
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }
}

/**
 * Declared model ids grouped by category, restricted to models whose effective
 * protocol can actually serve that category. This is what lets the classified
 * view distinguish "declared, no model yet" (待添加模型) from "not this
 * category" without re-deriving the transport matrix on the client.
 */
function modelsByKindForDefinition(def: ProviderDef): Partial<Record<ConnectionKind, string[]>> {
  const grouped: Partial<Record<ConnectionKind, string[]>> = {};
  for (const kind of CONNECTION_KINDS) grouped[kind] = [];
  for (const model of def.models) {
    if (!transportAllowsKind(model.transport ?? def.transport, model.kind)) continue;
    grouped[model.kind]?.push(model.modelName);
  }
  return grouped;
}

/**
 * Shared, tolerant JSON read. The mutation middleware already enforced the
 * content type and byte ceiling, so a malformed body is simply `invalid_input`.
 */
async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}
