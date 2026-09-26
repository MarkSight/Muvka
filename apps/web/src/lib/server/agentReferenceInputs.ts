/**
 * 解析用户消息里的 `@[kind:name]` 引用，把被引用的章节/工作区/素材正文与图片挂进本轮输入。
 *
 * 数据通道：用户消息 → 本模块（按项目查库）→ 拼成一段 `[Referenced materials …]` 文本 + 文件引用
 * → agent stream 路由把文件解析成附件。
 * 隔离：每个查询都带 `projectId`（D-024），引不到别人项目的内容；引不到就静默跳过，不报错。
 * 上限：单个被引用对象的正文最多取 `MENTION_CONTENT_LIMIT`（6000 字符）并在结尾加省略号；
 * 图片按素材自身的生成图 / 参考图取一张，扩展名不识别的按 `image/png` 处理。
 * 附件（用户上传的文件）不在这里处理：数量与大小上限由 agent stream 路由执行，常量在
 * `packages/shared/src/provider.ts`（`MAX_AGENT_ATTACHMENTS` 8 个、`MAX_AGENT_ATTACHMENT_BYTES`
 * 20 MiB）；超数量返回 413 `too_many_attachments`，单文件超字节预算返回 413 `resource_too_large`。
 */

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

/** `@[chapter:名称]` / `@[workspace:kind]` / `@[asset:名称或id]`；其它 kind 不识别。 */
const MENTION_RE = /@\[(chapter|workspace|asset):([^\]]+)\]/g;
/** 单个被引用对象注入提示词的正文上限，单位字符；超出部分截断加省略号。 */
const MENTION_CONTENT_LIMIT = 6000;

/**
 * 解析并拼装 @ 引用。不返回错误：查不到的引用静默跳过，最终没有任何命中时 `text` 为 null。
 * 同一素材被多次引用只保留一个文件引用（按 `sourceKind:sourceId:localRef` 去重），
 * 但正文块按出现顺序各留一份。
 */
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

/**
 * 按 kind 查引用对象。`workspace` 依次尝试剧本工作区（按 `kind` 精确匹配）、剧集（名称模糊）、
 * 制作工作区（同名取最近更新的一个）——它们是三类不同的工作区，名字可能撞车，所以按这个顺序定优先级。
 */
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

/**
 * 查素材：先查 `assets`，没有再查 `derivedAssets`。名称以 `ast_`/`dst_` 开头时按 id 精确匹配，
 * 否则按名称模糊匹配取第一行。正文只用描述与提示词，不注入图片字节。
 */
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
