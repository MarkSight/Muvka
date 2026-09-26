/**
 * 安全组合门禁：按源码文本核对各安全 owner 仍接在真实运行路径上，并守住负向 fixture 的存在。
 *
 * 为什么用源码断言而不是运行时断言：这几条守的是「有没有接线」——中间件是否调用校验、
 * provider 路由是否走封存、流式与媒体路径是否改用有界读取。真跑一遍要构造完整 Next 运行时与
 * 外部依赖，而接线断掉在源码里一眼可见。
 * 守护的契约：mutation 校验、审批上下文、凭证封存与回环绑定仍在位；`storage.ts`、
 * `comfyClient.ts` 与 agent stream 路由不得回到整段 `arrayBuffer()` 或无预算的 base64 解码；
 * 运行时代码里不得出现形如密钥的字面量；负向 fixture 文件必须仍然存在。
 * 来源：docs/designs/_map.md「安全组合门禁」与 docs/designs/2026-07-10-项目安全审计与修复规划.md。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 这些路径都相对仓库根，测试必须从仓库根运行（脚本测试统一如此）。
const read = (path) => readFileSync(path, "utf8");

test("security owners are wired into live request, agent, storage and packaged paths", () => {
  const middleware = read("apps/web/src/middleware.ts");
  const agent = read("apps/web/src/lib/server/agent.ts");
  const providerRoute = read("apps/web/src/app/api/providers/[providerId]/route.ts");
  const systemConfigOwner = read("apps/web/src/lib/server/dataObjects/systemConfigCommands.ts");
  const runtimeHost = read("scripts/runtime-host.mjs");

  assert.match(middleware, /validateMutationMetadata/);
  assert.match(agent, /createApprovalContext/);
  assert.match(agent, /executeApprovedTool/);
  assert.match(providerRoute, /upsertProviderConfig/);
  assert.match(systemConfigOwner, /sealProviderInputValues/);
  assert.match(runtimeHost, /LOOPBACK = "127\.0\.0\.1"/);
  assert.match(runtimeHost, /MARKARTLAND_RUNTIME_TOKEN/);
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
    "scripts/runtime-host.test.mjs",
    "apps/web/src/app/api/runtime/health/route.ts",
  ];
  for (const path of fixtures) assert.ok(read(path).length > 100, `${path} is missing`);
});
