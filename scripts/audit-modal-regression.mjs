/** 真实 Chromium 回归，隔离挂载生产 ConfirmDialog；docs/fixlog/2026-09-30-audit-ui-modal.md。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const requireVitest = createRequire(requireWeb.resolve("vitest/package.json"));
const requireVite = createRequire(requireVitest.resolve("vite/package.json"));
const { build } = requireVite("esbuild");
const { chromium } = requireWeb("@playwright/test");
const bundle = await build({
  stdin: {
    contents: `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {ConfirmDialog} from './src/components/ConfirmDialog';
    function Fixture() {
      const [open,setOpen]=useState(false); const [pending,setPending]=useState(false);
      window.pending = value => setPending(value);
      return <><button id="trigger" onClick={()=>setOpen(true)}>Open confirmation</button>
        <button id="outside">Outside</button>
        {open && <ConfirmDialog title="Delete fixture" message="Irreversible fixture deletion" pending={pending}
          confirmLabel="Delete fixture" onCancel={()=>setOpen(false)} onConfirm={()=>{}} />}</>;
    }
    createRoot(document.getElementById('root')).render(<Fixture/>);
  `,
    resolveDir: fileURLToPath(new URL("../apps/web/", import.meta.url)),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "iife",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"test"' },
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage();
  await page.setContent(
    '<!doctype html><html lang="en"><head><title>Modal regression</title></head><body><main id="root"></main></body></html>',
  );
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.locator("#trigger").click();
  await page.getByRole("dialog", { name: "Delete fixture" }).waitFor();
  await page.waitForFunction(() => document.querySelector("dialog")?.matches(":modal"));
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => ["trigger", "outside"].includes(document.activeElement?.id)),
      false,
    );
  }
  await page.addScriptTag({
    content: readFileSync(requireWeb.resolve("axe-core/axe.min.js"), "utf8"),
  });
  const violations = await page.evaluate(async () =>
    (await window.axe.run(document.querySelector("dialog"))).violations.map((v) => v.id),
  );
  assert.deepEqual(violations, []);
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "trigger");
  await page.locator("#trigger").click();
  await page.evaluate(() => window.pending(true));
  await page.waitForFunction(() => document.querySelector("dialog button")?.disabled === true);
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog").count(), 1);
  console.log(
    "AUDIT_MODAL_REGRESSION initial-cancel/tab-isolation/escape/restore/pending/axe PASS",
  );
} finally {
  await browser.close();
}
