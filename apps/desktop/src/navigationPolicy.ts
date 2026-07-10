export type DesktopNavigationDecision = "app" | "external" | "deny";

const EXTERNAL_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

export function isAppUrl(url: string, port: number): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.port === String(port)
    );
  } catch {
    return false;
  }
}

export function decideDesktopNavigation(url: string, port: number): DesktopNavigationDecision {
  if (isAppUrl(url, port)) return "app";
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(url).protocol) ? "external" : "deny";
  } catch {
    return "deny";
  }
}
