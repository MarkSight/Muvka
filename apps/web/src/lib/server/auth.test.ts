import { describe, expect, it } from "vitest";
import { SESSION_COOKIE_MAX_AGE_SECONDS, sessionCookieOptions } from "./auth";

describe("session cookies", () => {
  it("persists local login sessions across app restarts", () => {
    const options = sessionCookieOptions();

    expect(options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    });
    expect(options.expires).toBeInstanceOf(Date);
    expect(options.expires.getTime()).toBeGreaterThan(Date.now());
  });
});
