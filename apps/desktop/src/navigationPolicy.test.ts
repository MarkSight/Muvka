import assert from "node:assert/strict";
import test from "node:test";
import { decideDesktopNavigation, isAppUrl } from "./navigationPolicy";

test("keeps only the configured loopback origin inside the desktop shell", () => {
  assert.equal(isAppUrl("http://127.0.0.1:4520/p/one", 4520), true);
  assert.equal(isAppUrl("http://localhost:4520/p/one", 4520), true);
  assert.equal(isAppUrl("http://127.0.0.1:4521/p/one", 4520), false);
  assert.equal(isAppUrl("https://127.0.0.1:4520/p/one", 4520), false);
});

test("allows explicit browser protocols and denies unknown or privileged protocols", () => {
  assert.equal(decideDesktopNavigation("https://example.test/docs", 4520), "external");
  assert.equal(decideDesktopNavigation("mailto:hello@example.test", 4520), "external");
  assert.equal(decideDesktopNavigation("file:///etc/passwd", 4520), "deny");
  assert.equal(decideDesktopNavigation("javascript:alert(1)", 4520), "deny");
  assert.equal(decideDesktopNavigation("custom-protocol://payload", 4520), "deny");
  assert.equal(decideDesktopNavigation("not a url", 4520), "deny");
});
