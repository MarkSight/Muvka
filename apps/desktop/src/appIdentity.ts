import { join } from "node:path";

export const DESKTOP_APP_NAME = "MarkArtLand";

interface ElectronAppIdentity {
  getPath(name: "appData"): string;
  setName(name: string): void;
  setPath(name: "userData", path: string): void;
}

export function desktopUserDataPath(appDataPath: string): string {
  return join(appDataPath, DESKTOP_APP_NAME);
}

export function configureDesktopAppIdentity(app: ElectronAppIdentity): void {
  app.setName(DESKTOP_APP_NAME);
  app.setPath("userData", desktopUserDataPath(app.getPath("appData")));
}
