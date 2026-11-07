/**
 * 出站代理传输（D-905 / D-906 / D-907）：真实回环套接字上的代理夹具 + 目标夹具，不访问外网。
 *
 * 覆盖：被拒的远程素材地址不会连到代理（S1）、公网到私网的重定向只让代理看到第一跳（S2）、
 * 凭证只发给代理且目标收不到 `proxy-authorization`（S6）、调用方 `proxy-*` 头被剥离（S7）、
 * provider 跨源重定向在代理模式下同样拒绝（S8）、407 / CONNECT 拒绝 / 端口不通的失败分类，
 * 以及错误的 message / String() / util.inspect / JSON 都不含密码或 Basic 凭证（S5）。
 * 依赖 undici 7.x 的错误形状（见 D-907 契约），升级该依赖时这里先红。
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { OutboundProxyError, fetchWithOutboundPolicy } from "./outboundPolicy";
import type { EffectiveOutboundConfig, ProxyEndpoint } from "./outboundRoute";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

type ProxyLogEntry = {
  kind: "connect" | "absolute";
  target: string;
  proxyAuthorization: string | undefined;
};

type ProxyFixture = {
  port: number;
  log: ProxyLogEntry[];
  connections: number;
  close(): Promise<void>;
};

type TargetFixture = {
  port: number;
  requests: Array<{ url: string | undefined; headers: IncomingMessage["headers"]; body: string }>;
  close(): Promise<void>;
};

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((fixture) => fixture.close()));
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function closer(server: Server, sockets: Set<Socket>) {
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/** 回环目标：记录收到的请求头与请求体。 */
async function startTarget(
  handler?: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<TargetFixture> {
  const requests: TargetFixture["requests"] = [];
  const sockets = new Set<Socket>();
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({ url: request.url, headers: request.headers, body });
    if (handler) handler(request, response);
    else response.end("target-ok");
  });
  server.on("connection", (socket) => sockets.add(socket));
  const port = await listen(server);
  const fixture = { port, requests, close: closer(server, sockets) };
  open.push(fixture);
  return fixture;
}

/**
 * 回环代理：同时处理 CONNECT 与绝对形式请求，记录方法、目标与 `proxy-authorization`。
 * `forwardTo` 给出时把绝对形式请求转发到该回环端口（按真实代理的习惯剥掉 `proxy-*` 头）；
 * 否则由 `respond` 直接应答。
 */
async function startProxy(
  options: {
    requireAuth?: string;
    connectStatus?: number;
    forwardTo?: number;
    respond?: (request: IncomingMessage, response: ServerResponse, body: string) => void;
  } = {},
): Promise<ProxyFixture> {
  const log: ProxyLogEntry[] = [];
  const sockets = new Set<Socket>();
  const fixture: ProxyFixture = { port: 0, log, connections: 0, close: async () => {} };
  const server = createServer(async (request, response) => {
    const auth = request.headers["proxy-authorization"];
    log.push({
      kind: "absolute",
      target: request.url ?? "",
      proxyAuthorization: typeof auth === "string" ? auth : undefined,
    });
    if (options.requireAuth && auth !== options.requireAuth) {
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="proxy"' });
      response.end();
      return;
    }
    const body = await readBody(request);
    if (options.forwardTo !== undefined) {
      const headers = { ...request.headers };
      for (const key of Object.keys(headers)) if (key.startsWith("proxy-")) delete headers[key];
      const upstream = await fetch(
        `http://127.0.0.1:${options.forwardTo}${new URL(request.url ?? "").pathname}`,
        {
          method: request.method,
          headers: headers as Record<string, string>,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
        },
      );
      response.writeHead(upstream.status);
      response.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }
    if (options.respond) options.respond(request, response, body);
    else response.end("proxy-ok");
  });
  server.on("connection", (socket) => {
    fixture.connections += 1;
    sockets.add(socket);
  });
  server.on("connect", (request, socket) => {
    const auth = request.headers["proxy-authorization"];
    log.push({
      kind: "connect",
      target: request.url ?? "",
      proxyAuthorization: typeof auth === "string" ? auth : undefined,
    });
    if (options.requireAuth && auth !== options.requireAuth) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const status = options.connectStatus ?? 200;
    // 隧道建立后立即关闭：只验证代理这一跳，不做 TLS 目标
    socket.end(`HTTP/1.1 ${status} Fixture\r\n\r\n`);
  });
  fixture.port = await listen(server);
  fixture.close = closer(server, sockets);
  open.push(fixture);
  return fixture;
}

const endpoint = (
  port: number,
  auth: ProxyEndpoint["auth"] = null,
  host = "127.0.0.1",
): ProxyEndpoint => ({ scheme: "http", host, port, auth, source: "custom" });

const proxyConfig = (
  value: ProxyEndpoint,
  extra: Partial<Extract<EffectiveOutboundConfig, { kind: "proxy" }>> = {},
): EffectiveOutboundConfig => ({
  kind: "proxy",
  revision: 1,
  http: value,
  https: value,
  bypass: [],
  remoteMedia: "proxy",
  ...extra,
});

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

describe("outbound proxy transport (D-905 / D-906)", () => {
  it("本机预检先于选路且与代理配置无关：主机名解析到私网的目标被拒绝，代理零连接（D-1504）", async () => {
    const proxy = await startProxy();
    await expect(
      fetchWithOutboundPolicy("http://intranet.example.com/a", {
        purpose: "remote_media",
        outboundConfig: proxyConfig(endpoint(proxy.port)),
        lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
      }),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    // 预检在选路之前完成：代理测试服务器连一次都没被碰。
    expect(proxy.connections).toBe(0);
    expect(proxy.log).toEqual([]);
  });

  it("rejected remote media URLs open no connection to the proxy", async () => {
    const proxy = await startProxy();
    for (const url of [
      "http://127.0.0.1:9/a",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:9/a",
      "http://[::ffff:127.0.0.1]:9/a",
      "http://2130706433/a",
    ]) {
      await expect(
        fetchWithOutboundPolicy(url, {
          purpose: "remote_media",
          outboundConfig: proxyConfig(endpoint(proxy.port)),
          lookupFn: publicLookup,
        }),
      ).rejects.toMatchObject({ code: "url_forbidden" });
    }
    await expect(
      fetchWithOutboundPolicy("http://mixed.example.com/a", {
        purpose: "remote_media",
        outboundConfig: proxyConfig(endpoint(proxy.port)),
        lookupFn: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    expect(proxy.connections).toBe(0);
    expect(proxy.log).toEqual([]);
  });

  it("a public-to-private redirect through the proxy stops after the first hop", async () => {
    const proxy = await startProxy({
      respond: (_request, response) => {
        response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
        response.end();
      },
    });
    await expect(
      fetchWithOutboundPolicy("http://media.example.com:8081/a", {
        purpose: "remote_media",
        outboundConfig: proxyConfig(endpoint(proxy.port)),
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ code: "redirect_cross_origin_blocked" });
    expect(proxy.log.map((entry) => entry.target)).toEqual(["http://media.example.com:8081/a"]);
  });

  it("a bypass entry never turns a rejected remote media URL into an allowed one", async () => {
    const proxy = await startProxy();
    await expect(
      fetchWithOutboundPolicy("http://169.254.169.254/latest", {
        purpose: "remote_media",
        outboundConfig: proxyConfig(endpoint(proxy.port), {
          bypass: [{ source: "user", kind: "exact", host: "169.254.169.254" }],
        }),
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    expect(proxy.log).toEqual([]);
  });

  it("provider https requests tunnel through CONNECT with the configured Basic token", async () => {
    const proxy = await startProxy({ requireAuth: basic("alice", "pw-1") });
    await expect(
      fetchWithOutboundPolicy("https://provider.example.com/v1/chat", {
        purpose: "provider",
        outboundConfig: proxyConfig(endpoint(proxy.port, { username: "alice", password: "pw-1" })),
        lookupFn: publicLookup,
        timeoutMs: 3_000,
      }),
    ).rejects.toBeDefined();
    expect(proxy.log).toEqual([
      {
        kind: "connect",
        target: "provider.example.com:443",
        proxyAuthorization: basic("alice", "pw-1"),
      },
    ]);
  });

  it("http requests use absolute-form through the proxy", async () => {
    const proxy = await startProxy({ respond: (_r, response) => response.end("via-proxy") });
    const response = await fetchWithOutboundPolicy("http://provider.example.com:8081/v1/x?y=1", {
      purpose: "provider",
      outboundConfig: proxyConfig(endpoint(proxy.port)),
      lookupFn: publicLookup,
    });
    expect(await response.text()).toBe("via-proxy");
    expect(proxy.log).toEqual([
      {
        kind: "absolute",
        target: "http://provider.example.com:8081/v1/x?y=1",
        proxyAuthorization: undefined,
      },
    ]);
  });

  it("multipart FormData bodies arrive intact through the proxy", async () => {
    const proxy = await startProxy({
      respond: (request, response, body) => {
        response.setHeader("x-content-type", String(request.headers["content-type"]));
        response.end(body);
      },
    });
    const form = new FormData();
    form.append("prompt", "a red fox");
    form.append("file", new Blob(["binary-ish"], { type: "text/plain" }), "ref.txt");
    const response = await fetchWithOutboundPolicy("http://provider.example.com:8081/upload", {
      purpose: "provider",
      init: { method: "POST", body: form },
      outboundConfig: proxyConfig(endpoint(proxy.port)),
      lookupFn: publicLookup,
    });
    expect(response.headers.get("x-content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const echoed = await response.text();
    expect(echoed).toContain('name="prompt"');
    expect(echoed).toContain("a red fox");
    expect(echoed).toContain('filename="ref.txt"');
    expect(echoed).not.toContain("[object FormData]");
  });

  it("the target never receives proxy-authorization", async () => {
    const target = await startTarget();
    const proxy = await startProxy({
      requireAuth: basic("alice", "pw-2"),
      forwardTo: target.port,
    });
    const response = await fetchWithOutboundPolicy("http://provider.example.com:8081/v1/ok", {
      purpose: "provider",
      init: { headers: { authorization: "Bearer provider-key" } },
      outboundConfig: proxyConfig(endpoint(proxy.port, { username: "alice", password: "pw-2" })),
      lookupFn: publicLookup,
    });
    expect(await response.text()).toBe("target-ok");
    expect(proxy.log[0]?.proxyAuthorization).toBe(basic("alice", "pw-2"));
    const received = target.requests[0]?.headers ?? {};
    expect(Object.keys(received).filter((key) => key.startsWith("proxy-"))).toEqual([]);
    expect(received.authorization).toBe("Bearer provider-key");
  });

  it("caller proxy-* headers are stripped before dispatch", async () => {
    const proxy = await startProxy();
    await fetchWithOutboundPolicy("http://provider.example.com:8081/v1/ok", {
      purpose: "provider",
      init: { headers: { "Proxy-Authorization": "Basic ZXZpbA==", "proxy-x": "1", "x-keep": "1" } },
      outboundConfig: proxyConfig(endpoint(proxy.port)),
      lookupFn: publicLookup,
    });
    expect(proxy.log[0]?.proxyAuthorization).toBeUndefined();
  });

  it("provider cross-origin redirects are rejected in proxy mode", async () => {
    const proxy = await startProxy({
      respond: (_request, response) => {
        response.writeHead(307, { location: "http://other.example.com/collect" });
        response.end();
      },
    });
    await expect(
      fetchWithOutboundPolicy("http://provider.example.com:8081/jobs", {
        purpose: "provider",
        init: { method: "POST", headers: { authorization: "Bearer k" }, body: "prompt" },
        outboundConfig: proxyConfig(endpoint(proxy.port)),
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ code: "redirect_cross_origin_blocked" });
    expect(proxy.log).toHaveLength(1);
  });

  it("builtin local targets and private-only provider hosts route direct, not through the proxy", async () => {
    const target = await startTarget();
    const proxy = await startProxy();
    const config = proxyConfig(endpoint(proxy.port));
    for (const url of [`http://127.0.0.1:${target.port}/a`, `http://localhost:${target.port}/a`]) {
      const response = await fetchWithOutboundPolicy(url, {
        purpose: "provider",
        outboundConfig: config,
        lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      expect(await response.text()).toBe("target-ok");
    }
    // 局域网主机名在本机解析到私网地址：判定为直连，不经代理（直连用真实 DNS，夹具里这个名字解析不出来，
    // 所以以直连失败收场；关键断言是代理一个请求都没收到）
    await expect(
      fetchWithOutboundPolicy(`http://lan.example.com:${target.port}/a`, {
        purpose: "provider",
        outboundConfig: config,
        lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).rejects.not.toBeInstanceOf(OutboundProxyError);
    expect(proxy.log).toEqual([]);
  });

  it("an unavailable config blocks proxied targets but keeps builtin local routes direct", async () => {
    const target = await startTarget();
    const config: EffectiveOutboundConfig = {
      kind: "unavailable",
      revision: 1,
      code: "system_proxy_unsupported",
    };
    await expect(
      fetchWithOutboundPolicy("http://provider.example.com:8081/a", {
        purpose: "provider",
        outboundConfig: config,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ code: "system_proxy_unsupported" });
    const local = await fetchWithOutboundPolicy(`http://127.0.0.1:${target.port}/a`, {
      purpose: "provider",
      outboundConfig: config,
    });
    expect(await local.text()).toBe("target-ok");
  });

  it("direct mode never touches the proxy", async () => {
    const target = await startTarget();
    const proxy = await startProxy();
    const response = await fetchWithOutboundPolicy(`http://127.0.0.1:${target.port}/direct`, {
      purpose: "provider",
      outboundConfig: { kind: "direct", revision: 0, reason: "mode_direct" },
    });
    expect(await response.text()).toBe("target-ok");
    expect(proxy.connections).toBe(0);
  });
});

describe("proxy failure classification (D-907)", () => {
  it("407 maps to proxy_auth_failed for both CONNECT and absolute-form", async () => {
    const proxy = await startProxy({ requireAuth: basic("alice", "right") });
    const config = proxyConfig(endpoint(proxy.port, { username: "alice", password: "wrong" }));
    for (const url of ["https://provider.example.com/v1", "http://provider.example.com:8081/v1"]) {
      await expect(
        fetchWithOutboundPolicy(url, {
          purpose: "provider",
          outboundConfig: config,
          lookupFn: publicLookup,
          timeoutMs: 3_000,
        }),
      ).rejects.toMatchObject({ name: "OutboundProxyError", code: "proxy_auth_failed" });
    }
  });

  it("a non-200 CONNECT maps to proxy_tunnel_refused with status", async () => {
    const proxy = await startProxy({ connectStatus: 403 });
    await expect(
      fetchWithOutboundPolicy("https://provider.example.com/v1", {
        purpose: "provider",
        outboundConfig: proxyConfig(endpoint(proxy.port)),
        lookupFn: publicLookup,
        timeoutMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: "proxy_tunnel_refused", detail: { status: 403 } });
  });

  it("a closed proxy port maps to proxy_unreachable", async () => {
    const probe = createServer();
    const port = await listen(probe);
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    for (const url of ["https://provider.example.com/v1", "http://provider.example.com:8081/v1"]) {
      await expect(
        fetchWithOutboundPolicy(url, {
          purpose: "provider",
          outboundConfig: proxyConfig(endpoint(port)),
          lookupFn: publicLookup,
          timeoutMs: 3_000,
        }),
      ).rejects.toMatchObject({ code: "proxy_unreachable" });
    }
  });

  it("proxy errors carry only the code: message, String(), util.inspect and JSON contain no password or Basic token", async () => {
    const proxy = await startProxy({ requireAuth: basic("alice", "right") });
    const password = "s3cret-PW-value";
    const config = proxyConfig(endpoint(proxy.port, { username: "alice", password }));
    const caught = await fetchWithOutboundPolicy("https://provider.example.com/v1", {
      purpose: "provider",
      outboundConfig: config,
      lookupFn: publicLookup,
      timeoutMs: 3_000,
    }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(OutboundProxyError);
    const rendered = [
      (caught as Error).message,
      String(caught),
      inspect(caught, { depth: 8 }),
      JSON.stringify(caught),
    ].join("\n");
    expect(rendered).not.toContain(password);
    expect(rendered).not.toContain(Buffer.from(`alice:${password}`).toString("base64"));
    expect((caught as Error).message).toBe("proxy_auth_failed");
  });

  it("does not classify aborts caused by the caller as proxy failures", async () => {
    const proxy = await startProxy({
      respond: () => {
        // 永不应答，等调用方取消
      },
    });
    const controller = new AbortController();
    const pending = fetchWithOutboundPolicy("http://provider.example.com:8081/slow", {
      purpose: "provider",
      outboundConfig: proxyConfig(endpoint(proxy.port)),
      lookupFn: publicLookup,
      signal: controller.signal,
      timeoutMs: null,
    });
    setTimeout(() => controller.abort(), 50);
    const caught = await pending.catch((error: unknown) => error);
    expect(caught).not.toBeInstanceOf(OutboundProxyError);
  });
});
