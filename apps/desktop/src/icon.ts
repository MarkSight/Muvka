import { join } from "node:path";

const APP_ICON_FILE = "app-icon.png";

export function resolveAppIconPath(paths: {
  appPath: string;
  moduleDir: string;
  exists: (path: string) => boolean;
}): string | null {
  const candidates = [
    join(paths.appPath, "assets", APP_ICON_FILE),
    join(paths.moduleDir, "..", "assets", APP_ICON_FILE),
  ];
  return candidates.find(paths.exists) ?? null;
}
