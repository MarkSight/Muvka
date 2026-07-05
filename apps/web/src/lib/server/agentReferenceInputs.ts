import { basename, extname } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  chapters,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  scriptWorkspaces,
} from "@markartland/db";
import { and, desc, eq, like } from "drizzle-orm";

export interface AgentMentionFileRef {
  localRef: string;
  filename: string;
  mediaType: string;
  sourceKind: "asset_mention";
  sourceId: string;
}

export interface AgentMentionReferences {
  text: string | null;
  files: AgentMentionFileRef[];
}

const MENTION_RE = /@\[(chapter|workspace|asset):([^\]]+)\]/g;
const MENTION_CONTENT_LIMIT = 6000;

export function resolveAgentMentionReferences(
  db: MarkArtLandDb,
  projectId: string,
  content: string,
): AgentMentionReferences {
  const blocks: string[] = [];
  const files: AgentMentionFileRef[] = [];
  const seenFiles = new Set<string>();
  for (const match of content.matchAll(MENTION_RE)) {
    const [, kind, rawName] = match;
    const name = (rawName ?? "").trim();
    if (!kind || !name) continue;
    const reference = lookupMention(db, projectId, kind, name);
    if (!reference) continue;
    blocks.push(`### ${kind}: ${name}\n${clip(reference.body)}`);
    for (const file of reference.files) {
      const key = `${file.sourceKind}:${file.sourceId}:${file.localRef}`;
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      files.push(file);
    }
  }
  return {
    text:
      blocks.length === 0
        ? null
        : `[Referenced materials — provided by the user via @-mentions]\n${blocks.join("\n\n")}`,
    files,
  };
}

function lookupMention(
  db: MarkArtLandDb,
  projectId: string,
  kind: string,
  name: string,
): { body: string; files: AgentMentionFileRef[] } | null {
  switch (kind) {
    case "chapter": {
      const row = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.projectId, projectId), like(chapters.title, `%${name}%`)))
        .get();
      return row ? { body: row.content, files: [] } : null;
    }
    case "workspace": {
      const script = db
        .select()
        .from(scriptWorkspaces)
        .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, name)))
        .get();
      if (script) return { body: script.content, files: [] };
      const episode = db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), like(scriptEpisodes.name, `%${name}%`)))
        .get();
      if (episode) return { body: episode.content, files: [] };
      const production = db
        .select()
        .from(episodeProductionWorkspaces)
        .where(
          and(
            eq(episodeProductionWorkspaces.projectId, projectId),
            eq(episodeProductionWorkspaces.kind, name),
          ),
        )
        .orderBy(desc(episodeProductionWorkspaces.updatedAt))
        .get();
      return production ? { body: production.content, files: [] } : null;
    }
    case "asset":
      return lookupAssetMention(db, projectId, name);
    default:
      return null;
  }
}

function lookupAssetMention(
  db: MarkArtLandDb,
  projectId: string,
  nameOrId: string,
): { body: string; files: AgentMentionFileRef[] } | null {
  const base = db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        nameOrId.startsWith("ast_") ? eq(assets.id, nameOrId) : like(assets.name, `%${nameOrId}%`),
      ),
    )
    .get();
  if (base) {
    return {
      body: `${base.description}\n\nPrompt: ${base.prompt}`,
      files: assetImageFileRefs({
        sourceId: base.id,
        name: base.name,
        generatedImagePath: base.generatedImagePath,
        referenceImagePath: base.referenceImagePath,
      }),
    };
  }

  const derived = db
    .select()
    .from(derivedAssets)
    .where(
      and(
        eq(derivedAssets.projectId, projectId),
        nameOrId.startsWith("dst_")
          ? eq(derivedAssets.id, nameOrId)
          : like(derivedAssets.name, `%${nameOrId}%`),
      ),
    )
    .get();
  if (!derived) return null;
  return {
    body: `${derived.name}\n\nPrompt: ${derived.prompt}`,
    files: assetImageFileRefs({
      sourceId: derived.id,
      name: derived.name,
      generatedImagePath: derived.generatedImagePath,
      referenceImagePath: derived.referenceImagePath,
    }),
  };
}

function assetImageFileRefs(input: {
  sourceId: string;
  name: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
}): AgentMentionFileRef[] {
  const localRef = input.generatedImagePath ?? input.referenceImagePath;
  if (!localRef) return [];
  return [
    {
      localRef,
      filename: basename(localRef) || `${input.name}.png`,
      mediaType: mediaTypeFromPath(localRef),
      sourceKind: "asset_mention",
      sourceId: input.sourceId,
    },
  ];
}

function mediaTypeFromPath(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".pdf":
      return "application/pdf";
    default:
      return "image/png";
  }
}

function clip(text: string): string {
  return text.length > MENTION_CONTENT_LIMIT ? `${text.slice(0, MENTION_CONTENT_LIMIT)}...` : text;
}
