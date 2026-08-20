import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep, win32 } from "node:path";
import {
  type MarkArtLandDb,
  agentSessions,
  dataPath,
  dataRoot,
  normalizeStoredRef,
  resolveDataPath,
} from "@markartland/db";
import { and, desc, eq } from "drizzle-orm";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const DEFAULT_READ_CHARS = 12_000;
const MAX_READ_CHARS = 24_000;
const MAX_SNIPPET_CHARS = 800;
const MAX_ARCHIVE_BYTES = 1024 * 1024;
const LOCAL_PATH_REDACTION = "[local-path-redacted]";

export type AgentArchiveUnavailableReason =
  | "metadata_missing"
  | "invalid_reference"
  | "project_mismatch"
  | "file_missing"
  | "not_a_file"
  | "file_too_large"
  | "legacy_format"
  | "session_unavailable";

export interface AgentArchiveChunkSource {
  chunkId: string;
  chunkIndex: number;
  sessionId: string;
  sessionTitle: string;
  topics: string;
  createdAt: number;
}

export type AgentArchiveChunkMetadata = AgentArchiveChunkSource &
  (
    | { availability: "available" }
    | { availability: "unavailable"; unavailableReason: AgentArchiveUnavailableReason }
  );

export type AgentArchiveSearchMatch = AgentArchiveChunkMetadata & {
  snippet: string;
};

export interface AgentArchivePage<T> {
  items: T[];
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export type AgentArchiveReadResult =
  | (AgentArchiveChunkSource & {
      availability: "available";
      content: string;
      truncated: boolean;
    })
  | {
      availability: "unavailable";
      sessionId: string;
      chunkIndex: number;
      unavailableReason: AgentArchiveUnavailableReason;
    };

interface StoredChunk {
  path: string;
  topics: string;
  createdAt: number;
}

interface ArchiveEntry {
  source: AgentArchiveChunkSource;
  stored: StoredChunk | null;
}

class ArchiveUnavailableError extends Error {
  constructor(readonly reason: AgentArchiveUnavailableReason) {
    super(reason);
  }
}

function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !win32.isAbsolute(rel))
  );
}

function redactLocalPaths(value: string): string {
  const root = dataRoot();
  const normalizedRoot = root.replace(/\\/g, "/");
  return value
    .replaceAll(root, LOCAL_PATH_REDACTION)
    .replaceAll(normalizedRoot, LOCAL_PATH_REDACTION)
    .replace(/file:\/\/[^\s"'<>`]+/gi, LOCAL_PATH_REDACTION)
    .replace(/[A-Za-z]:[\\/][^\s"'<>`]+/g, LOCAL_PATH_REDACTION)
    .replace(/\\\\[^\s"'<>`]+/g, LOCAL_PATH_REDACTION)
    .replace(
      /\/(?:Users|home|Volumes|private|tmp|var|opt|etc)\/[^\s"'<>`]+/g,
      LOCAL_PATH_REDACTION,
    );
}

function normalizeStoredChunk(value: unknown): StoredChunk | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { path?: unknown; topics?: unknown; createdAt?: unknown };
  if (
    typeof candidate.path !== "string" ||
    !candidate.path.trim() ||
    typeof candidate.topics !== "string" ||
    typeof candidate.createdAt !== "number" ||
    !Number.isFinite(candidate.createdAt)
  ) {
    return null;
  }
  return {
    path: candidate.path,
    topics: candidate.topics,
    createdAt: candidate.createdAt,
  };
}

function archiveEntries(db: MarkArtLandDb, projectId: string): ArchiveEntry[] {
  if (!isSinglePathSegment(projectId)) return [];
  const sessions = db
    .select({
      id: agentSessions.id,
      title: agentSessions.title,
      chunks: agentSessions.chunks,
      updatedAt: agentSessions.updatedAt,
    })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.updatedAt), desc(agentSessions.id))
    .all();

  return sessions
    .filter((session) => isSinglePathSegment(session.id))
    .flatMap((session) => {
      const chunks = Array.isArray(session.chunks) ? session.chunks : [null];
      return chunks.map((raw, chunkIndex): ArchiveEntry => {
        const stored = normalizeStoredChunk(raw);
        return {
          source: {
            chunkId: `${session.id}:${chunkIndex}`,
            chunkIndex,
            sessionId: session.id,
            sessionTitle: redactLocalPaths(session.title),
            topics: redactLocalPaths(stored?.topics ?? ""),
            createdAt: stored?.createdAt ?? session.updatedAt,
          },
          stored,
        };
      });
    })
    .sort(
      (left, right) =>
        right.source.createdAt - left.source.createdAt ||
        left.source.sessionId.localeCompare(right.source.sessionId) ||
        left.source.chunkIndex - right.source.chunkIndex,
    );
}

function resolveArchiveFile(projectId: string, stored: StoredChunk): string {
  let normalized: string | null;
  try {
    normalized = normalizeStoredRef(stored.path);
  } catch {
    throw new ArchiveUnavailableError("invalid_reference");
  }
  if (!normalized || !isSinglePathSegment(projectId)) {
    throw new ArchiveUnavailableError("invalid_reference");
  }

  const projectPrefix = `projects/${projectId}/chunks/`;
  if (!normalized.startsWith(projectPrefix)) {
    throw new ArchiveUnavailableError("project_mismatch");
  }

  let candidate: string;
  try {
    candidate = resolveDataPath(normalized);
  } catch {
    throw new ArchiveUnavailableError("invalid_reference");
  }
  if (!existsSync(candidate)) throw new ArchiveUnavailableError("file_missing");

  let root: string;
  let full: string;
  try {
    root = realpathSync(dataPath("projects", projectId, "chunks"));
    full = realpathSync(candidate);
  } catch {
    throw new ArchiveUnavailableError("file_missing");
  }
  if (!isInside(realpathSync(dataRoot()), root) || !isInside(root, full)) {
    throw new ArchiveUnavailableError("project_mismatch");
  }

  const stat = statSync(full);
  if (!stat.isFile()) throw new ArchiveUnavailableError("not_a_file");
  if (stat.size > MAX_ARCHIVE_BYTES) throw new ArchiveUnavailableError("file_too_large");
  return full;
}

function readArchiveContent(projectId: string, stored: StoredChunk): string {
  const content = readFileSync(resolveArchiveFile(projectId, stored), "utf8");
  if (!/^### (?:user|assistant|tool)\s*$/m.test(content)) {
    throw new ArchiveUnavailableError("legacy_format");
  }
  return redactLocalPaths(content);
}

function inspectEntry(projectId: string, entry: ArchiveEntry): AgentArchiveChunkMetadata {
  if (!entry.stored) {
    return { ...entry.source, availability: "unavailable", unavailableReason: "metadata_missing" };
  }
  try {
    readArchiveContent(projectId, entry.stored);
    return { ...entry.source, availability: "available" };
  } catch (error) {
    return {
      ...entry.source,
      availability: "unavailable",
      unavailableReason: error instanceof ArchiveUnavailableError ? error.reason : "file_missing",
    };
  }
}

function pagination(offsetInput?: number, limitInput?: number): { offset: number; limit: number } {
  const offset =
    typeof offsetInput === "number" && Number.isInteger(offsetInput) && offsetInput > 0
      ? offsetInput
      : 0;
  const requested =
    typeof limitInput === "number" && Number.isInteger(limitInput) && limitInput > 0
      ? limitInput
      : DEFAULT_PAGE_SIZE;
  return { offset, limit: Math.min(requested, MAX_PAGE_SIZE) };
}

function page<T>(items: T[], offset: number, limit: number): AgentArchivePage<T> {
  const selected = items.slice(offset, offset + limit);
  const nextOffset = offset + selected.length;
  return {
    items: selected,
    offset,
    limit,
    total: items.length,
    hasMore: nextOffset < items.length,
    nextOffset: nextOffset < items.length ? nextOffset : null,
  };
}

export function listAgentArchiveChunks(
  db: MarkArtLandDb,
  input: { projectId: string; offset?: number; limit?: number },
): AgentArchivePage<AgentArchiveChunkMetadata> {
  const { offset, limit } = pagination(input.offset, input.limit);
  const selected = page(archiveEntries(db, input.projectId), offset, limit);
  return {
    ...selected,
    items: selected.items.map((entry) => inspectEntry(input.projectId, entry)),
  };
}

function excerpt(content: string, query: string): string {
  const matchAt = content.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, matchAt === -1 ? 0 : matchAt - Math.floor(MAX_SNIPPET_CHARS / 3));
  return content.slice(start, start + MAX_SNIPPET_CHARS).trim();
}

export function searchAgentArchive(
  db: MarkArtLandDb,
  input: { projectId: string; query: string; offset?: number; limit?: number },
): AgentArchivePage<AgentArchiveSearchMatch> {
  const { offset, limit } = pagination(input.offset, input.limit);
  const query = input.query.trim().slice(0, 256);
  if (!query) return page([], offset, limit);

  const allEntries = archiveEntries(db, input.projectId);
  const matches: AgentArchiveSearchMatch[] = [];
  const queryLower = query.toLowerCase();
  for (const entry of allEntries) {
    const metadataMatch = [
      entry.source.sessionId,
      entry.source.sessionTitle,
      entry.source.topics,
    ].some((value) => value.toLowerCase().includes(queryLower));
    if (!entry.stored) {
      if (metadataMatch) {
        matches.push({
          ...entry.source,
          availability: "unavailable",
          unavailableReason: "metadata_missing",
          snippet: "",
        });
      }
      continue;
    }
    try {
      const content = readArchiveContent(input.projectId, entry.stored);
      if (!metadataMatch && !content.toLowerCase().includes(queryLower)) continue;
      matches.push({
        ...entry.source,
        availability: "available",
        snippet: excerpt(content, query),
      });
    } catch (error) {
      if (!metadataMatch) continue;
      matches.push({
        ...entry.source,
        availability: "unavailable",
        unavailableReason: error instanceof ArchiveUnavailableError ? error.reason : "file_missing",
        snippet: "",
      });
    }
  }
  return page(matches, offset, limit);
}

export function readAgentArchiveChunk(
  db: MarkArtLandDb,
  input: { projectId: string; sessionId: string; chunkIndex: number; maxChars?: number },
): AgentArchiveReadResult {
  const unavailable = (reason: AgentArchiveUnavailableReason): AgentArchiveReadResult => ({
    availability: "unavailable",
    sessionId: input.sessionId,
    chunkIndex: input.chunkIndex,
    unavailableReason: reason,
  });
  if (
    !isSinglePathSegment(input.projectId) ||
    !isSinglePathSegment(input.sessionId) ||
    !Number.isInteger(input.chunkIndex) ||
    input.chunkIndex < 0
  ) {
    return unavailable("session_unavailable");
  }

  const session = db
    .select({ title: agentSessions.title, chunks: agentSessions.chunks })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, input.projectId),
        eq(agentSessions.id, input.sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!session || !Array.isArray(session.chunks) || input.chunkIndex >= session.chunks.length) {
    return unavailable("session_unavailable");
  }

  const stored = normalizeStoredChunk(session.chunks[input.chunkIndex]);
  if (!stored) return unavailable("metadata_missing");
  try {
    const content = readArchiveContent(input.projectId, stored);
    const requested =
      typeof input.maxChars === "number" && Number.isInteger(input.maxChars) && input.maxChars > 0
        ? input.maxChars
        : DEFAULT_READ_CHARS;
    const maxChars = Math.min(requested, MAX_READ_CHARS);
    return {
      chunkId: `${input.sessionId}:${input.chunkIndex}`,
      chunkIndex: input.chunkIndex,
      sessionId: input.sessionId,
      sessionTitle: redactLocalPaths(session.title),
      topics: redactLocalPaths(stored.topics),
      createdAt: stored.createdAt,
      availability: "available",
      content: content.slice(0, maxChars),
      truncated: content.length > maxChars,
    };
  } catch (error) {
    return unavailable(error instanceof ArchiveUnavailableError ? error.reason : "file_missing");
  }
}
