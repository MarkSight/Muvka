import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const webDir = resolve(process.argv[2] ?? join(root, "apps", "web"));
const port = Number(process.env.MARKARTLAND_SECURITY_PROBE_PORT ?? 4537);
const origin = `http://127.0.0.1:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), "markartland-security-probe-"));
const runtimeHost = join(root, "scripts", "runtime-host.mjs");

const server = spawn(process.execPath, [runtimeHost, "start", String(port)], {
  cwd: webDir,
  env: {
    ...process.env,
    MARKARTLAND_DATA_DIR: dataDir,
    MARKARTLAND_RUNTIME_WEB_DIR: webDir,
    MARKARTLAND_RUNTIME_NODE: process.execPath,
    NODE_ENV: "production",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
server.stdout.on("data", (chunk) => {
  output += String(chunk);
});
server.stderr.on("data", (chunk) => {
  output += String(chunk);
});

try {
  await waitForServer();
  assertLoopbackListener();

  const loginPage = await fetch(`${origin}/login`);
  assert(loginPage.status === 200, `login page status ${loginPage.status}`);
  assertHeaders(loginPage.headers);
  assertHydratableScriptPolicy(await loginPage.text(), loginPage.headers);

  const forgedHost = await rawJsonRequest("/api/auth/login", {
    Host: "attacker.invalid",
  });
  assert(forgedHost.status === 403, `forged Host returned ${forgedHost.status}`);

  const forgedOrigin = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://attacker.invalid" },
    body: JSON.stringify({ name: "owner", password: "strong-password" }),
  });
  assert(forgedOrigin.status === 403, `forged Origin returned ${forgedOrigin.status}`);

  const login = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ name: "owner", password: "strong-password" }),
  });
  assert(login.status === 200, `login returned ${login.status}`);
  const cookie = login.headers.get("set-cookie") ?? "";
  assert(/HttpOnly/i.test(cookie), "session cookie is not HttpOnly");
  assert(/SameSite=Lax/i.test(cookie), "session cookie is not SameSite=Lax");
  const sessionCookie = cookie.split(";", 1)[0];

  const projectResponse = await fetch(`${origin}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie: sessionCookie },
    body: JSON.stringify({ name: "Security Probe" }),
  });
  assert(projectResponse.status === 200, `project creation returned ${projectResponse.status}`);
  const projectId = (await projectResponse.json()).project.id;
  const mediaDir = join(dataDir, "storage", "images");
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(
    join(mediaDir, "probe.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>throw new Error("executed")</script></svg>',
  );
  const media = await fetch(
    `${origin}/api/projects/${projectId}/media?path=${encodeURIComponent("storage/images/probe.svg")}`,
    { headers: { cookie: sessionCookie } },
  );
  assert(media.status === 200, `SVG media returned ${media.status}`);
  assert(media.headers.get("content-type") === "application/octet-stream", "SVG stayed active");
  assert(/attachment/i.test(media.headers.get("content-disposition") ?? ""), "SVG not attached");
  const mediaCsp = media.headers.get("content-security-policy") ?? "";
  assert(
    mediaCsp.includes("sandbox") || mediaCsp.includes("object-src 'none'"),
    "SVG lacks active-content isolation policy",
  );

  console.log("browser runtime security probe: PASS");
} finally {
  spawnSync(process.execPath, [runtimeHost, "stop"], {
    cwd: webDir,
    env: { ...process.env, MARKARTLAND_DATA_DIR: dataDir, MARKARTLAND_RUNTIME_WEB_DIR: webDir },
    stdio: "ignore",
    windowsHide: true,
  });
  server.kill("SIGTERM");
  await Promise.race([
    new Promise((resolveDone) => server.once("exit", resolveDone)),
    new Promise((resolveDone) => setTimeout(resolveDone, 3000)),
  ]);
  if (!server.killed) server.kill("SIGKILL");
  rmSync(dataDir, { recursive: true, force: true });
}

async function waitForServer() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`server exited early\n${output}`);
    try {
      const response = await fetch(`${origin}/login`);
      if (response.status < 500) return;
    } catch {}
    await new Promise((resolveDone) => setTimeout(resolveDone, 250));
  }
  throw new Error(`server did not become ready\n${output}`);
}

function assertHeaders(headers) {
  assert(headers.get("x-content-type-options") === "nosniff", "nosniff missing");
  assert(headers.get("x-frame-options") === "DENY", "frame denial missing");
  assert(headers.get("referrer-policy") === "no-referrer", "referrer policy missing");
  const csp = headers.get("content-security-policy") ?? "";
  assert(csp.includes("frame-ancestors 'none'"), "CSP frame-ancestors missing");
  assert(csp.includes("object-src 'none'"), "CSP object-src missing");
}

function assertHydratableScriptPolicy(html, headers) {
  const csp = headers.get("content-security-policy") ?? "";
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)];
  assert(scripts.length > 0, "login page has no application scripts");

  // `strict-dynamic` ignores the `self` source once a nonce is present. Next's
  // production external bundles are not nonced, so allowing that combination
  // would turn the server-rendered page into an inert, non-hydrated UI.
  if (csp.includes("'strict-dynamic'")) {
    assert(
      scripts.every(([tag]) => /\bnonce=["'][^"']+["']/i.test(tag)),
      "strict-dynamic blocks nonce-less Next application scripts",
    );
  }
}

function assertLoopbackListener() {
  if (process.platform === "win32") return;
  const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
    encoding: "utf8",
  });
  assert(result.status === 0, `listener probe failed: ${result.stderr}`);
  const listeners = result.stdout.split("\n").filter((line) => line.includes("LISTEN"));
  assert(listeners.length > 0, "no listening socket found");
  assert(
    listeners.every((line) => line.includes(`127.0.0.1:${port}`) || line.includes(`[::1]:${port}`)),
    `non-loopback listener detected: ${listeners.join(" | ")}`,
  );
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function rawJsonRequest(path, headers) {
  const body = JSON.stringify({ name: "owner", password: "strong-password" });
  return new Promise((resolveRequest, rejectRequest) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolveRequest({ status: response.statusCode ?? 0 }));
      },
    );
    req.once("error", rejectRequest);
    req.end(body);
  });
}
