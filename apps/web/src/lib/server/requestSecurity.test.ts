import { describe, expect, it } from "vitest";
import { consumeLoginAttempt, resetLoginAttempts } from "./loginRateLimit";
import {
  LOGIN_ATTEMPT_LIMIT,
  type RequestBodyError,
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
  });

  it("rejects oversized declared bodies before a route reads them", () => {
    expect(
      validateMutationMetadata(request({ "content-length": String(33 * 1024 * 1024) })),
    ).toEqual({ code: "payload_too_large", status: 413 });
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
});

describe("login attempt budget", () => {
  it("blocks the next attempt after the fixed budget and can reset after success", () => {
    const key = `test-${Date.now()}`;
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) expect(consumeLoginAttempt(key, 1)).toBe(true);
    expect(consumeLoginAttempt(key, 1)).toBe(false);
    resetLoginAttempts(key);
    expect(consumeLoginAttempt(key, 1)).toBe(true);
  });
});
