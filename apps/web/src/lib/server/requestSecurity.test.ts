// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  consumeLoginAttempt,
  consumeLoginAttempts,
  loginAttemptKeys,
  resetLoginAttempts,
} from "./loginRateLimit";
import {
  LOGIN_ATTEMPT_LIMIT,
  readFormDataBody,
  readJsonBody,
  validateMutationMetadata,
} from "./requestSecurity";

function request(headers: Record<string, string> = {}, body = "{}") {
  return new Request("http://127.0.0.1:4520/api/test", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("mutation request metadata", () => {
  it("accepts the app origin and rejects foreign host, origin, and content type", () => {
    expect(validateMutationMetadata(request({ origin: "http://127.0.0.1:4520" }))).toBeNull();
    expect(validateMutationMetadata(request({ host: "attacker.test" }))?.code).toBe("invalid_host");
    expect(validateMutationMetadata(request({ origin: "https://attacker.test" }))?.code).toBe(
      "invalid_origin",
    );
    expect(
      validateMutationMetadata(request({ "content-type": "text/plain", "content-length": "2" }))
        ?.code,
    ).toBe("invalid_content_type");
    expect(
      validateMutationMetadata(
        request({
          "content-type": "multipart/form-data; boundary=test",
          "content-length": "2",
        }),
      ),
    ).toBeNull();
  });

  it("rejects oversized declared bodies before a route reads them", () => {
    expect(
      validateMutationMetadata(request({ "content-length": String(33 * 1024 * 1024) })),
    ).toEqual({ code: "payload_too_large", status: 413 });
  });

  it("stays loopback-only by default and only widens via explicit MARKARTLAND_ALLOWED_HOSTS opt-in", () => {
    const previous = process.env.MARKARTLAND_ALLOWED_HOSTS;
    try {
      delete process.env.MARKARTLAND_ALLOWED_HOSTS;
      expect(validateMutationMetadata(request({ host: "192.0.2.10:4520" }))?.code).toBe(
        "invalid_host",
      );

      process.env.MARKARTLAND_ALLOWED_HOSTS = "192.0.2.10, other.example";
      expect(validateMutationMetadata(request({ host: "192.0.2.10:4520" }))).toBeNull();
      expect(
        validateMutationMetadata(
          request({
            host: "192.0.2.10:4520",
            origin: "http://192.0.2.10:4520",
          }),
        ),
      ).toBeNull();
      expect(validateMutationMetadata(request({ host: "still-untrusted.test" }))?.code).toBe(
        "invalid_host",
      );
    } finally {
      if (previous === undefined) delete process.env.MARKARTLAND_ALLOWED_HOSTS;
      else process.env.MARKARTLAND_ALLOWED_HOSTS = previous;
    }
  });
});

describe("bounded JSON body", () => {
  it("parses valid JSON and rejects the first byte above the route budget", async () => {
    await expect(readJsonBody(request({}, '{"ok":true}'), 11)).resolves.toEqual({ ok: true });
    await expect(readJsonBody(request({}, '{"ok":true}'), 10)).rejects.toMatchObject({
      code: "payload_too_large",
      status: 413,
    });
  });

  it("bounds streamed multipart bodies before form parsing", async () => {
    const form = new FormData();
    form.set("file", new File(["x".repeat(64)], "large.txt", { type: "text/plain" }));
    const request = new Request("http://127.0.0.1/upload", { method: "POST", body: form });

    await expect(readFormDataBody(request, 32)).rejects.toMatchObject({
      code: "payload_too_large",
      status: 413,
    });
  });
});

describe("login attempt budget", () => {
  it("blocks the next attempt after the fixed budget and can reset after success", () => {
    const key = `test-${Date.now()}`;
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) expect(consumeLoginAttempt(key, 1)).toBe(true);
    expect(consumeLoginAttempt(key, 1)).toBe(false);
    resetLoginAttempts(key);
    expect(consumeLoginAttempt(key, 1)).toBe(true);
  });

  it("enforces the username and IP dimensions independently", () => {
    const sourceIp = `198.51.100.${Date.now() % 200}`;
    const usernameKeys: string[] = [];
    try {
      for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) {
        const keys = loginAttemptKeys(`rotating-user-${Date.now()}-${i}`, sourceIp);
        usernameKeys.push(...keys);
        expect(consumeLoginAttempts(keys, 2)).toBe(true);
      }
      expect(
        consumeLoginAttempts(loginAttemptKeys(`rotating-user-${Date.now()}-blocked`, sourceIp), 2),
      ).toBe(false);
    } finally {
      resetLoginAttempts(usernameKeys);
    }

    const username = `fixed-user-${Date.now()}`;
    const ipKeys: string[] = [];
    try {
      for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) {
        const keys = loginAttemptKeys(username, `203.0.113.${i}`);
        ipKeys.push(...keys);
        expect(consumeLoginAttempts(keys, 3)).toBe(true);
      }
      expect(consumeLoginAttempts(loginAttemptKeys(username, "203.0.113.250"), 3)).toBe(false);
    } finally {
      resetLoginAttempts(ipKeys);
    }
  });
});
