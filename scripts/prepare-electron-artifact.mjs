import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ELECTRON_VERSION, electronLayout, probeElectron } from "./electron-runtime.mjs";

// Called only by the first preparation transaction, never by desktop startup.
const layout = electronLayout();
const receipt = JSON.parse(readFileSync(layout.receipt, "utf8"));
if (
  receipt.status !== "preparing" ||
  receipt.version !== ELECTRON_VERSION ||
  existsSync(layout.dist)
) {
  throw new Error("Artifact preparation is restricted to the first installation.");
}
writeFileSync(`${layout.receipt}.attempt`, "first installation", { flag: "wx" });
const require = createRequire(import.meta.url);
const packagePath = require.resolve("electron/package.json");
const electronRequire = createRequire(packagePath);
if (electronRequire("./package.json").version !== ELECTRON_VERSION)
  throw new Error("Electron package pin mismatch");
// @electron/get permits env overrides, including the version. They must never
// override the permanently pinned identity or disable checksum verification.
for (const key of Object.keys(process.env)) {
  if (
    /^(?:electron_|npm_config_(?:arch|platform|electron_)|npm_package_config_electron_|force_no_cache)/i.test(
      key,
    ) &&
    key !== "ELECTRON_GET_USE_PROXY"
  )
    delete process.env[key];
}
const { downloadArtifact } = await import(
  pathToFileURL(electronRequire.resolve("@electron/get")).href
);
const { extract } = await import(
  pathToFileURL(electronRequire.resolve("@electron-internal/extract-zip")).href
);
const checksums = electronRequire("./checksums.json");
const mirror =
  process.env.MARKARTLAND_ELECTRON_MIRROR ||
  "https://github.com/electron/electron/releases/download/";
console.log(`Preparing Electron ${ELECTRON_VERSION} once from ${mirror}`);
let lastProgress = 0;
const zip = await downloadArtifact({
  version: ELECTRON_VERSION,
  artifactName: "electron",
  platform: layout.platform,
  arch: layout.arch,
  force: false,
  cacheRoot: join(layout.root, "downloads"),
  checksums,
  mirrorOptions: {
    mirror,
    customDir: `v${ELECTRON_VERSION}`,
    customFilename: `electron-v${ELECTRON_VERSION}-${layout.platform}-${layout.arch}.zip`,
  },
  downloadOptions: {
    signal: AbortSignal.timeout(180_000),
    getProgressCallback: ({ transferred, total }) => {
      if (Date.now() - lastProgress > 1000) {
        console.log(`Electron download: ${transferred}/${total || "?"} bytes`);
        lastProgress = Date.now();
      }
    },
  },
});
const candidate = `${layout.dist}.preparing`;
if (existsSync(candidate))
  throw new Error("Incomplete first installation exists; refusing overwrite");
await extract(zip, { dir: candidate });
const candidateExecutable = layout.executable.replace(layout.dist, candidate);
const identity = probeElectron(candidateExecutable);
if (identity.version !== ELECTRON_VERSION || identity.arch !== layout.arch)
  throw new Error("Downloaded runtime identity mismatch");
renameSync(candidate, layout.dist);
writeFileSync(`${layout.receipt}.ready`, JSON.stringify({ ...receipt, status: "ready" }), {
  flag: "wx",
});
renameSync(`${layout.receipt}.ready`, layout.receipt);
console.log(
  `Electron ${ELECTRON_VERSION} verified and installed. Further installation is disabled.`,
);
