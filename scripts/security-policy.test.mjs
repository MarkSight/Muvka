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
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// 这些路径都相对仓库根，测试必须从仓库根运行（脚本测试统一如此）。
const read = (path) => readFileSync(path, "utf8");

/** 递归列出目录下的非测试 `.ts` 源文件（不含 dist、node_modules、`__tests__` 与 `*.test.ts`）。 */
function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "__tests__") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(full);
  }
  return out;
}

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
  assert.match(runtimeHost, /MUVKA_RUNTIME_TOKEN/);
});

test("bounded media paths contain no whole-response or unchecked base64 buffering", () => {
  const targets = [
    "apps/web/src/lib/server/storage.ts",
    "apps/web/src/lib/server/comfyClient.ts",
    "apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts",
    "apps/web/src/lib/server/agentTurnRunner.ts",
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

test("desktop shell permission handlers both go through decidePermission and the window stays isolated", () => {
  const desktop = read("scripts/desktop-main.mjs");
  assert.match(desktop, /import \{[^}]*decidePermission[^}]*\} from "\.\/runtime-host\.mjs"/);
  const request = desktop.slice(desktop.indexOf("setPermissionRequestHandler("));
  const requestBody = request.slice(0, request.indexOf("setPermissionCheckHandler("));
  assert.match(requestBody, /decidePermission\(/);
  const check = desktop.slice(desktop.indexOf("setPermissionCheckHandler("));
  const checkBody = check.slice(0, check.indexOf(");\n"));
  assert.match(checkBody, /decidePermission\(/);
  // 不再有无条件拒绝的旧处理器。
  assert.doesNotMatch(desktop, /setPermissionCheckHandler\(\(\) => false\)/);
  // 窗口仍无 preload、无 IPC 暴露给渲染层。
  assert.doesNotMatch(desktop, /preload/);
  assert.doesNotMatch(desktop, /contextBridge|ipcMain/);
  assert.match(desktop, /sandbox: true, contextIsolation: true, nodeIntegration: false/);
});

test("negative security fixtures cover trust boundaries and replay", () => {
  const fixtures = [
    "apps/web/src/lib/server/requestSecurity.test.ts",
    "apps/web/src/lib/server/outboundPolicy.test.ts",
    "apps/web/src/lib/server/localRefPolicy.test.ts",
    "apps/web/src/lib/server/resourceBudget.test.ts",
    "apps/web/src/lib/server/approvalHost.test.ts",
    "apps/web/src/lib/server/secrets.test.ts",
    "apps/web/src/lib/server/outboundRoute.test.ts",
    "apps/web/src/lib/server/outboundProxy.integration.test.ts",
    "scripts/runtime-host.test.mjs",
    "apps/web/src/app/api/runtime/health/route.ts",
  ];
  for (const path of fixtures) assert.ok(read(path).length > 100, `${path} is missing`);
});

test("outbound calls go through the outbound policy owner", () => {
  const roots = ["apps/web/src/lib/server", "apps/web/src/app/api"];
  for (const pkg of readdirSync("packages")) {
    const src = join("packages", pkg, "src");
    if (statSync(join("packages", pkg)).isDirectory() && existsDir(src)) roots.push(src);
  }
  const files = roots
    .flatMap(sourceFiles)
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file !== "apps/web/src/lib/server/outboundPolicy.ts");

  for (const file of files) {
    // 去掉注释再扫，说明文字里提到 fetch 不算调用。
    const source = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(source, /\bfetch\(/, `${file} calls a bare fetch(`);
    assert.doesNotMatch(source, /globalThis\.fetch/, `${file} reads globalThis.fetch`);
    assert.doesNotMatch(source, /from\s+["']node:https?["']/, `${file} imports node:http(s)`);
    assert.doesNotMatch(source, /from\s+["']undici["']/, `${file} imports the HTTP client library`);
  }

  // 出站入口自己必须显式指定 agent / dispatcher：缺任何一条，环境代理变量就能旁路 DNS 固定或接管直连。
  const owner = read("apps/web/src/lib/server/outboundPolicy.ts").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(owner, /agent:\s*false/, "pinned media requests must set agent: false");
  assert.match(
    owner,
    /dispatcher[,:]/,
    "proxied and direct fetches must pass an explicit dispatcher",
  );
  assert.match(
    owner,
    /from\s+["']undici["']/,
    "the outbound owner is the only importer of the HTTP client library",
  );
});

test("packages never default a fetch parameter to the global fetch", () => {
  const files = readdirSync("packages")
    .map((pkg) => join("packages", pkg, "src"))
    .filter(existsDir)
    .flatMap(sourceFiles);
  for (const file of files) {
    const source = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(source, /=\s*fetch\b/, `${file} defaults a parameter to fetch`);
    assert.doesNotMatch(source, /\?\?\s*fetch\b/, `${file} falls back to fetch`);
  }
});

test("allowedPrivateOrigins 只能来自已配置源（INV-2 白名单例外，D-1505）", () => {
  // 去掉注释再扫：说明文字里提到白名单不算构造。
  const stripComments = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // 白名单构造的唯二合法形态：providerBaseUrl(...).origin（已配置 provider 源站），
  // 或者既有白名单形参 / 聚合变量的透传。请求参数、任务输入、响应内容、重定向 Location 一律非法。
  const offenders = (source) =>
    source
      .split("\n")
      .filter(
        (line) =>
          /allowedPrivateOrigins\s*\.\s*push\(/.test(line) ||
          /allowedPrivateOrigins\b\s*(?::\s*[^=;]*)?=(?![=>])/.test(line),
      )
      .filter((line) => !/providerBaseUrl\(|:\s*string\[\]\s*=\s*\[\]\s*[;,)]?\s*$/.test(line));

  // 合成样本自证扫描有效：右侧不是 providerBaseUrl 的构造必须被判红（红证）。
  assert.deepEqual(
    offenders(stripComments("const allowedPrivateOrigins = [new URL(request.url).origin];")),
    ["const allowedPrivateOrigins = [new URL(request.url).origin];"],
    "扫描器必须抓到来自请求参数的白名单构造",
  );
  assert.deepEqual(
    offenders(
      stripComments("const allowedPrivateOrigins: string[] = [new URL(request.url).origin];"),
    ),
    ["const allowedPrivateOrigins: string[] = [new URL(request.url).origin];"],
    "带注解的非空构造同样必须被判红",
  );
  assert.deepEqual(
    offenders(
      stripComments(
        "allowedPrivateOrigins.push(new URL(providerBaseUrl(def, providerConfig, modelDef)).origin);",
      ),
    ),
    [],
    "扫描器必须放行 providerBaseUrl 构造",
  );

  // 白名单命名构造点全集（当前仅 videoRemoteRecovery.ts:1655 一处 push；无其它赋值）。
  const roots = ["apps/web/src/lib/server", "apps/web/src/app/api"];
  for (const root of roots) {
    for (const file of sourceFiles(root)) {
      const bad = offenders(stripComments(read(file)));
      assert.deepEqual(
        bad,
        [],
        `${file} 的 allowedPrivateOrigins 构造只能来自 providerBaseUrl(...)（已配置的 provider / ComfyUI 源）；发现请求参数、任务输入、响应内容或重定向 Location 来源时停下报告，不得顺手修`,
      );
    }
  }

  // 位置参数形态（workers.ts / productionWorkerServices.ts 的 storeRemoteAsset 第五参）：
  // 每个调用窗内必须是 providerBaseUrl(...) 数组或既有白名单形参的透传，不接受其它表达式。
  for (const file of [
    "apps/web/src/lib/server/workers.ts",
    "apps/web/src/lib/server/productionWorkerServices.ts",
  ]) {
    const source = stripComments(read(file));
    for (const window of storeRemoteAssetWindows(source)) {
      assert.match(
        window,
        /providerBaseUrl\(|\ballowed(Private)?Origins\b/,
        `${file} 的 storeRemoteAsset 白名单实参只能来自 providerBaseUrl(...) 或既有白名单形参：${window.slice(0, 120)}`,
      );
    }
  }
});

/** 抽出每个 storeRemoteAsset( 调用的完整括号窗（按括号配对）。 */
function storeRemoteAssetWindows(source) {
  const windows = [];
  let at = source.indexOf("storeRemoteAsset(");
  while (at >= 0) {
    let depth = 0;
    let end = at;
    for (; end < source.length; end++) {
      if (source[end] === "(") depth += 1;
      else if (source[end] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    windows.push(source.slice(at, end + 1));
    at = source.indexOf("storeRemoteAsset(", end);
  }
  return windows;
}

function existsDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
