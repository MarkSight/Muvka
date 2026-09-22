import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Vite rewrites static `new URL(relative, import.meta.url)` expressions to an
 * HTTP URL in jsdom. Source-reading tests need the repository file instead, so
 * restore only Vite's two repository-path forms after all built-in transforms.
 */
export function restoreRepositoryFileUrls(source: string, webRoot: string): string {
  return source.replace(
    /new URL\(("(?:\/@fs\/|\/src\/)[^"]+"),\s*self\.location\s*\)/g,
    (_match, encodedPath: string) => {
      const vitePath = JSON.parse(encodedPath) as string;
      const absolutePath = vitePath.startsWith("/@fs/")
        ? restoreViteFsPath(vitePath)
        : resolve(webRoot, `.${vitePath}`);
      return `new URL(${JSON.stringify(pathToFileURL(absolutePath).href)})`;
    },
  );
}

/**
 * Vite serves `/@fs/` + absolute path. POSIX keeps that path's leading slash
 * in the URL (`/@fs/repo/x`), while Windows keeps the drive payload as-is
 * (`/@fs/D:/x`) — so a payload that is not absolute for the current platform
 * lost its root slash to the prefix and needs it back.
 */
function restoreViteFsPath(vitePath: string): string {
  const fsPath = vitePath.slice("/@fs/".length);
  return isAbsolute(fsPath) ? fsPath : `/${fsPath}`;
}
