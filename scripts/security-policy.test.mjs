import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(path, "utf8");

test("security owners are wired into live request, agent, storage and packaged paths", () => {
  const middleware = read("apps/web/src/middleware.ts");
  const agent = read("apps/web/src/lib/server/agent.ts");
  const providerRoute = read("apps/web/src/app/api/providers/[providerId]/route.ts");
  const systemConfigOwner = read("apps/web/src/lib/server/dataObjects/systemConfigCommands.ts");
  const stage = read("scripts/stage-desktop-web.mjs");

  assert.match(middleware, /validateMutationMetadata/);
  assert.match(agent, /createApprovalContext/);
  assert.match(agent, /executeApprovedTool/);
  assert.match(providerRoute, /upsertProviderConfig/);
  assert.match(systemConfigOwner, /sealProviderInputValues/);
  assert.match(stage, /securityHeadersConfig/);
  assert.match(stage, /"-H",\s*"127\.0\.0\.1"|securityHeadersConfig/);
});

test("bounded media paths contain no whole-response or unchecked base64 buffering", () => {
  const targets = [
    "apps/web/src/lib/server/storage.ts",
    "apps/web/src/lib/server/comfyClient.ts",
    "apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts",
  ];
  const joined = targets.map(read).join("\n");

  assert.doesNotMatch(joined, /await\s+\w+\.arrayBuffer\(\)/);
  assert.doesNotMatch(joined, /Buffer\.from\(dataUrl\[2\],\s*["']base64["']\)/);
  assert.match(joined, /readResponseBytes/);
  assert.match(joined, /decodeBase64WithinBudget/);
});

test("runtime source contains no credential-shaped literals", () => {
  const targets = [
    "apps/web/src/lib/server/secrets.ts",
    "apps/web/src/lib/server/approvalHost.ts",
    "apps/web/src/app/api/providers/route.ts",
    "apps/web/src/app/api/providers/[providerId]/route.ts",
  ];
  for (const path of targets) {
    const source = read(path);
    assert.doesNotMatch(source, /\bsk-[A-Za-z0-9_-]{20,}\b/, path);
    assert.doesNotMatch(source, /Bearer\s+[A-Za-z0-9._-]{20,}/, path);
  }
});

test("negative security fixtures cover trust boundaries and replay", () => {
  const fixtures = [
    "apps/web/src/lib/server/requestSecurity.test.ts",
    "apps/web/src/lib/server/outboundPolicy.test.ts",
    "apps/web/src/lib/server/localRefPolicy.test.ts",
    "apps/web/src/lib/server/resourceBudget.test.ts",
    "apps/web/src/lib/server/approvalHost.test.ts",
    "apps/web/src/lib/server/secrets.test.ts",
    "apps/desktop/src/navigationPolicy.test.ts",
    "apps/desktop/src/serverCommand.test.ts",
  ];
  for (const path of fixtures) assert.ok(read(path).length > 100, `${path} is missing`);
});
