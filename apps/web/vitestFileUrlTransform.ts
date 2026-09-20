import { resolve } from "node:path";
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
        ? vitePath.slice(4).replace(/^\/([A-Za-z]:\/)/, "$1")
        : resolve(webRoot, `.${vitePath}`);
      return `new URL(${JSON.stringify(pathToFileURL(absolutePath).href)})`;
    },
  );
}
