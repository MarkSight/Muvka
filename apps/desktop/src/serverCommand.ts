import { join } from "node:path";

export function packagedServerCommand(paths: {
  resourcesPath: string;
  execPath: string;
  port: number;
  env?: NodeJS.ProcessEnv;
}): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const webDir = join(paths.resourcesPath, "web", "apps", "web");
  return {
    command: paths.execPath,
    args: [join(webDir, "server.js")],
    cwd: webDir,
    env: {
      ...(paths.env ?? process.env),
      ELECTRON_RUN_AS_NODE: "1",
      HOSTNAME: "127.0.0.1",
      PORT: String(paths.port),
    },
  };
}
