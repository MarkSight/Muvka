/** 真实生产 Next/HTTPS/Cookie/multipart 回归；docs/fixlog/2026-09-30-audit-request-origin.md。需先在根构建，使用隔离DataRoot。 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer as netServer } from "node:net";
import { join, resolve } from "node:path";
const root = resolve(".");
const requireWeb = createRequire(join(root, "apps/web/package.json"));
const { chromium } = requireWeb("@playwright/test");
const dir = mkdtempSync(join(root, ".tmp/csrf-audit-"));
const cert = join(dir, "cert.pem");
const key = join(dir, "key.pem");
const ssl = spawnSync(
  "C:/Program Files/Git/usr/bin/openssl.exe",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-subj",
    "/CN=app.audit.test",
    "-addext",
    "subjectAltName=DNS:app.audit.test,DNS:sibling.audit.test",
  ],
  { encoding: "utf8", windowsHide: true },
);
assert.equal(ssl.status, 0, ssl.stderr);
async function freePort() {
  const socket = netServer();
  await new Promise((r) => socket.listen(0, "127.0.0.1", r));
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  return port;
}
const proxyPort = await freePort();
const app = `https://app.audit.test:${proxyPort}`;
const sibling = `https://sibling.audit.test:${proxyPort}`;
const log = [];
const child = spawn(
  process.execPath,
  [join(root, "scripts/audit-next-https-fixture.cjs"), String(proxyPort), key, cert],
  {
    cwd: join(root, "apps/web"),
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: "production",
      MARKARTLAND_DEPLOYMENT: "local",
      MARKARTLAND_DATA_DIR: join(dir, "data"),
      MARKARTLAND_ALLOWED_HOSTS: "app.audit.test,sibling.audit.test",
      MARKARTLAND_RUNTIME_TOKEN: "audit-fixture-only",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let output = "";
child.stdout.on("data", (b) => {
  output += b;
});
child.stderr.on("data", (b) => {
  output += b;
});
let browser;
try {
  const until = Date.now() + 30000;
  while (!output.includes("ISOLATED_NEXT_HTTPS_READY") && Date.now() < until) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(child.exitCode, null, output.slice(-1500));
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP *.audit.test 127.0.0.1"],
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/assets/upload"))
      void req.allHeaders().then((h) =>
        log.push({
          origin: h.origin,
          site: h["sec-fetch-site"],
          cookie: !!h.cookie?.includes("mal_uid="),
        }),
      );
  });
  page.on("response", (res) => {
    if (res.request().method() === "POST" && res.url().includes("/assets/upload")) {
      const entry = log.at(-1);
      if (entry) entry.status = res.status();
    }
  });
  await page.goto(`${app}/__fixture`);
  const account = {
    name: `audit_${randomBytes(6).toString("hex")}`,
    password: randomBytes(20).toString("hex"),
  };
  const registration = await page.evaluate(async (body) => {
    const r = await fetch("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }, account);
  assert.equal(registration.status, 201, JSON.stringify(registration));
  const created = await page.evaluate(async () => {
    const r = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "CSRF isolated fixture" }),
    });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(created.status, 200, JSON.stringify(created));
  const project = created.body.project.id;
  async function upload(origin) {
    return page.evaluate(
      async ({ origin, project }) => {
        const form = new FormData();
        form.set("type", "card_art");
        form.set("name", `isolated-${location.hostname}`);
        form.set(
          "file",
          new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "audit.png", {
            type: "image/png",
          }),
        );
        try {
          const r = await fetch(`${origin}/api/projects/${project}/assets/upload`, {
            method: "POST",
            credentials: "include",
            body: form,
          });
          return { status: r.status };
        } catch (e) {
          return { corsBlocked: true, reason: e.message };
        }
      },
      { origin, project },
    );
  }
  const own = await upload(app);
  assert.equal(own.status, 201, JSON.stringify({ own, log }));
  const before = await page.evaluate(
    async (id) => (await (await fetch(`/api/projects/${id}/assets`)).json()).assets.length,
    project,
  );
  assert.equal(before, 1);
  await page.goto(`${sibling}/__fixture`);
  const attack = await upload(app);
  await page.goto(`${app}/__fixture`);
  const after = await page.evaluate(
    async (id) => (await (await fetch(`/api/projects/${id}/assets`)).json()).assets.length,
    project,
  );
  const expected = process.argv.includes("--expect-allow") ? 2 : 1;
  assert.equal(
    after,
    expected,
    JSON.stringify({ before, after, attack, log, server: output.slice(-1800) }),
  );
  const serverRequests = output.split(/\r?\n/).flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.method === "POST" ? [entry] : [];
    } catch {
      return [];
    }
  });
  assert.equal(serverRequests.at(-1).cookie, true);
  assert.equal(serverRequests.at(-1).site, "same-site");
  console.log(
    JSON.stringify(
      {
        result: expected === 1 ? "BLOCKED" : "CONFIRMED_MUTATION",
        before,
        after,
        attack,
        requests: serverRequests,
        dataRoot: "isolated",
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  child.kill();
  writeFileSync(join(dir, "next.log"), output);
}
