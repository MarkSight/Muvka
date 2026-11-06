/**
 * 系统代理读取（`systemProxy.ts`）的行为测试：操作系统设置优先、环境变量其次、都没有则 none；
 * 命令超时或失败一律抛 `system_proxy_unreadable`；环境变量里的凭证只出现在 `credentials`，不进快照。
 *
 * 全部走注入的 `runCommand` 与 env，不起子进程、不读真实注册表。
 */
import { describe, expect, it } from "vitest";
import { readSystemProxy } from "./systemProxy";

const REG_ENABLED = [
  "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
  "    ProxyEnable    REG_DWORD    0x1",
  "    ProxyServer    REG_SZ    127.0.0.1:7890",
  "    ProxyOverride    REG_SZ    <local>;10.*",
  "",
].join("\r\n");

const REG_PAC = [
  "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
  "    ProxyEnable    REG_DWORD    0x0",
  "    AutoConfigURL    REG_SZ    http://corp.test/proxy.pac",
  "",
].join("\r\n");

const SCUTIL = [
  "<dictionary> {",
  "  ExcludeSimpleHostnames : 1",
  "  HTTPEnable : 1",
  "  HTTPPort : 8080",
  "  HTTPProxy : 10.1.1.1",
  "  HTTPSEnable : 0",
  "}",
].join("\n");

describe("readSystemProxy (D-903)", () => {
  it("uses OS settings first, environment second, and reports none otherwise", async () => {
    const calls: string[] = [];
    const win = await readSystemProxy({
      platform: "win32",
      env: { HTTPS_PROXY: "http://env.test:3128" },
      now: () => 1000,
      runCommand: async (file, args) => {
        calls.push([file, ...args].join(" "));
        return REG_ENABLED;
      },
    });
    expect(win.snapshot.source).toBe("os");
    expect(win.snapshot.http).toEqual({ host: "127.0.0.1", port: 7890, hasAuth: false });
    expect(win.snapshot.bypass).toContain("<local>");
    expect(win.snapshot.readAt).toBe(1000);
    expect(calls[0]).toMatch(/^reg query /);

    const mac = await readSystemProxy({
      platform: "darwin",
      env: {},
      runCommand: async () => SCUTIL,
    });
    expect(mac.snapshot.source).toBe("os");
    expect(mac.snapshot.http?.host).toBe("10.1.1.1");
    expect(mac.snapshot.https).toBeNull();

    const env = await readSystemProxy({
      platform: "win32",
      env: { https_proxy: "http://u:p%40ss@env.test:3128", no_proxy: "internal.test" },
      runCommand: async () => "",
    });
    expect(env.snapshot.source).toBe("environment");
    expect(env.snapshot.https).toEqual({ host: "env.test", port: 3128, hasAuth: true });
    expect(env.credentials.https).toEqual({ username: "u", password: "p@ss" });
    expect(JSON.stringify(env.snapshot)).not.toContain("p@ss");

    const none = await readSystemProxy({ platform: "linux", env: {}, runCommand: async () => "" });
    expect(none.snapshot).toMatchObject({ source: "none", platform: "other", http: null });
    expect(none.snapshot.unsupported).toEqual([]);
  });

  it("reports an auto-config script as unsupported when nothing else is configured", async () => {
    const read = await readSystemProxy({
      platform: "win32",
      env: {},
      runCommand: async () => REG_PAC,
    });
    expect(read.snapshot.source).toBe("none");
    expect(read.snapshot.unsupported).toEqual(["auto_config_script"]);
  });

  it("a command timeout yields system_proxy_unreadable", async () => {
    await expect(
      readSystemProxy({
        platform: "win32",
        env: {},
        timeoutMs: 20,
        runCommand: () => new Promise(() => {}),
      }),
    ).rejects.toThrow("system_proxy_unreadable");
    await expect(
      readSystemProxy({
        platform: "darwin",
        env: {},
        runCommand: async () => {
          throw new Error("exit 1");
        },
      }),
    ).rejects.toThrow("system_proxy_unreadable");
  });
});
