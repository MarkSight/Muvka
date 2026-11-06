/**
 * 解析用户消息里的 `@[kind:name]` 引用，把被引用的章节/工作区/素材正文与图片挂进本轮输入。
 *
 * 数据通道：用户消息 → 本模块（按项目查库）→ 拼成一段 `[Referenced materials …]` 文本 + 文件引用
 * → agent stream 路由把文件解析成附件。
 * 隔离：每个查询都带 `projectId`（D-024），引不到别人项目的内容；章节 / 工作区引不到就静默跳过，
 * 素材引用解析不出（不存在、同名多个）写成 `[Unresolved mention: X]` 段，不报错也不猜。
 * 上限：单个被引用对象的正文最多取 `MENTION_CONTENT_LIMIT`（6000 字符）并在结尾加省略号；
 * 图片按素材自身的生成图 / 参考图取一张，扩展名不识别的按 `image/png` 处理。
 * 附件（用户上传的文件）不在这里处理：数量与大小上限由 agent stream 路由执行，常量在
 * `packages/shared/src/provider.ts`（`MAX_AGENT_ATTACHMENTS` 8 个、`MAX_AGENT_ATTACHMENT_BYTES`
 * 20 MiB）；超数量返回 413 `too_many_attachments`，单文件超字节预算返回 413 `resource_too_large`。
 */

import { basename, extname } from "node:path";
import {
  type MuvkaDb,
  assets,
  chapters,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  scriptWorkspaces,
} from "@muvka/db";
import { and, desc, eq, like } from "drizzle-orm";
import { AGENT_MENTION_PATTERN } from "../agentMentionSyntax";

/** 一个被引用素材的图片文件引用；`localRef` 是 Data Root 引用，不是宿主路径。 */
export interface AgentMentionFileRef {
  localRef: string;
  filename: string;
  mediaType: string;
  sourceKind: "asset_mention";
  /** 素材行 id（`assets` 或 `derivedAssets`），用于去重与归属。 */
  sourceId: string;
}

/** 解析结果：`text` 为 null 表示没有任何命中（调用方不要拼接空段），`files` 已跨引用去重。 */
export interface AgentMentionReferences {
  text: string | null;
  files: AgentMentionFileRef[];
}

/** 单个被引用对象注入提示词的正文上限，单位字符；超出部分截断加省略号。 */
const MENTION_CONTENT_LIMIT = 6000;

/**
 * 解析并拼装 @ 引用。不返回错误：查不到的章节 / 工作区引用静默跳过，素材引用写未解析段；
 * 没有任何段时 `text` 为 null。
 * 同一素材被多次引用只保留一个文件引用（按 `sourceKind:sourceId:localRef` 去重），
 * 但正文块按出现顺序各留一份。
 */
export function resolveAgentMentionReferences(
  db: MuvkaDb,
  projectId: string,
  content: string,
): AgentMentionReferences {
  const blocks: string[] = [];
  const files: AgentMentionFileRef[] = [];
  const seenFiles = new Set<string>();
  for (const match of content.matchAll(AGENT_MENTION_PATTERN)) {
    const [, kind, rawName] = match;
    const name = (rawName ?? "").trim();
    if (!kind || !name) continue;
    const reference = lookupMention(db, projectId, kind, name);
    if (!reference) {
      // 素材引用不静默丢弃：让模型看到这个名字没有解析成功，而不是当作已提供。
      if (kind === "asset") blocks.push(`[Unresolved mention: ${name}]`);
      continue;
    }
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

/**
 * 按 kind 查引用对象。`workspace` 依次尝试剧本工作区（按 `kind` 精确匹配）、剧集（名称模糊）、
 * 制作工作区（同名取最近更新的一个）——它们是三类不同的工作区，名字可能撞车，所以按这个顺序定优先级。
 */
function lookupMention(
  db: MuvkaDb,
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

type AssetRow = typeof assets.$inferSelect;
type DerivedAssetRow = typeof derivedAssets.$inferSelect;

function assetMention(base: AssetRow): { body: string; files: AgentMentionFileRef[] } {
  return {
    body: `${base.description}

Prompt: ${base.prompt}`,
    files: assetImageFileRefs({
      sourceId: base.id,
      name: base.name,
      generatedImagePath: base.generatedImagePath,
      referenceImagePath: base.referenceImagePath,
    }),
  };
}

function derivedAssetMention(derived: DerivedAssetRow): {
  body: string;
  files: AgentMentionFileRef[];
} {
  return {
    body: `${derived.name}

Prompt: ${derived.prompt}`,
    files: assetImageFileRefs({
      sourceId: derived.id,
      name: derived.name,
      generatedImagePath: derived.generatedImagePath,
      referenceImagePath: derived.referenceImagePath,
    }),
  };
}

/**
 * 查素材：先按 id 在 `assets` 与 `derivedAssets` 两张表精确查（不按前缀猜表，id 前缀与表不一定对应）；
 * 没有 id 命中时按名称精确匹配，且两张表合计恰好一条才算命中。同名多个或没有都返回 null，由调用方
 * 写成「未解析」，不猜最近对象（INV-2）。正文只用描述与提示词，不注入图片字节。
 */
function lookupAssetMention(
  db: MuvkaDb,
  projectId: string,
  nameOrId: string,
): { body: string; files: AgentMentionFileRef[] } | null {
  const byId = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, nameOrId)))
    .get();
  if (byId) return assetMention(byId);
  const derivedById = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, nameOrId)))
    .get();
  if (derivedById) return derivedAssetMention(derivedById);

  const byName = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.name, nameOrId)))
    .limit(2)
    .all();
  const derivedByName = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.name, nameOrId)))
    .limit(2)
    .all();
  if (byName.length + derivedByName.length !== 1) return null;
  const only = byName[0];
  if (only) return assetMention(only);
  const derivedOnly = derivedByName[0];
  return derivedOnly ? derivedAssetMention(derivedOnly) : null;
}

/** 生成图优先于参考图；两者都没有（素材只有提示词）时返回空数组，本轮不带图片附件。 */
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

/**
 * 按扩展名给 media type；未知扩展名按 `image/png` 兜底，因为素材图片绝大多数是 png，
 * 给错类型只会影响 provider 的 MIME 声明而不会改变字节。
 */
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

/** 正文超限截断：单位字符（UTF-16 码元），末尾用三个点提示内容不完整。 */
function clip(text: string): string {
  return text.length > MENTION_CONTENT_LIMIT ? `${text.slice(0, MENTION_CONTENT_LIMIT)}...` : text;
}
