// regression: 界面操作状态边界（2026-09-07）
// 复盘：docs/fixlog/2026-09-07-ui-operation-review.md
// PLAYWRIGHT_MODULE_PATH 指向已安装的 playwright 包；CHROME_PATH 可指定浏览器。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const requireVitest = createRequire(requireWeb.resolve("vitest/package.json"));
const requireVite = createRequire(requireVitest.resolve("vite/package.json"));
const { build } = requireVite("esbuild");
const { chromium } = requireWeb(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const bundle = await build({
  stdin: {
    contents: `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {CommandPalette} from './src/components/workflow/CommandPalette';
      import {ConfirmDialog, useConfirm} from './src/components/ConfirmDialog';
      import {AssetTagPanel} from './src/components/assets/AssetTagPanel';
      import {ChaptersSheet} from './src/app/p/[projectId]/novel/page';
      window.events = []; window.requests = [];
      const root = createRoot(document.getElementById('root'));
      function Confirmation() {
        const {confirm, dialog} = useConfirm();
        window.ask = label => confirm(label).then(ok => window.events.push([label, ok]));
        return dialog;
      }
      function Tags({tags}) {
        const [values, setValues] = useState(tags);
        return <AssetTagPanel mode="edit" tags={values} onAdd={tag => {
          window.events.push(tag); setValues(v => [...v, tag]);
        }} />;
      }
      window.mount = (kind, options = {}) => flushSync(() => root.render(
        kind === 'chapters' ? <ChaptersSheet projectId="p1" canWrite={false} novelId="n1" tasks={[]}
          sourceFocus={null} onChanged={() => {}} chapters={[{id:'c1',index:1,title:'Chapter One',outline:'Outline',
          summary:'',wordCount:10,writeState:'done',writeError:null,eventState:'done',eventError:null}]} /> :
        kind === 'search' ? <CommandPalette projectId={options.projectId || 'p1'} open={true}
          onOpenChange={value => window.events.push(['open', value])}
          recentItems={[{id:'recent',title:'Recent item',route:'/recent'}]} /> :
        kind === 'confirm' ? <Confirmation /> :
        kind === 'pending' ? <ConfirmDialog message="Pending operation" pending
          onCancel={() => window.events.push('cancel')} onConfirm={() => window.events.push('confirm')} /> :
        kind === 'tags' ? <Tags tags={options.tags || []} /> : null
      ));
    `,
    resolveDir: `${root}/apps/web`,
    loader: "tsx",
  },
  bundle: true,
  define: { "process.env": "{}" },
  write: false,
  format: "iife",
  jsx: "automatic",
  plugins: [
    {
      name: "ui-boundaries",
      setup(builder) {
        builder.onLoad({ filter: /novel[\\/]page\.tsx$/ }, (args) => ({
          contents: `${readFileSync(args.path, "utf8")}\nexport {ChaptersSheet};`,
          loader: "tsx",
        }));
        builder.onResolve(
          {
            filter:
              /^(@tanstack\/react-query|@\/components\/workflow\/useWorkflowAnchor|@\/lib\/client\/generationStream)$/,
          },
          (args) => ({ path: args.path, namespace: "fixture" }),
        );
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
          contents:
            args.path === "@tanstack/react-query"
              ? `export const useQuery = () => ({data:{events:[{confirmState:'confirmed'}]}});
             export const useQueryClient = () => ({invalidateQueries:async () => {}});
             export const useMutation = () => ({mutate:payload => window.events.push(['mutate',payload])});`
              : args.path.endsWith("useWorkflowAnchor")
                ? "export const useWorkflowAnchor = () => ({setAnchor:()=>{}});"
                : "export const useGenerationStream = () => null; export const isStreaming = () => false;",
          loader: "js",
        }));
        builder.onResolve(
          { filter: /^(@\/lib\/(api|i18n\/provider)|next\/navigation)$/ },
          (args) => ({
            path: args.path,
            namespace: "boundary",
          }),
        );
        builder.onLoad({ filter: /.*/, namespace: "boundary" }, (args) => ({
          contents:
            args.path === "@/lib/api"
              ? "export const api = url => new Promise((resolve,reject) => window.requests.push({url,resolve,reject}));"
              : args.path === "next/navigation"
                ? "export const useParams = () => ({projectId:'p1'}); export const useRouter = () => ({push: route => window.events.push(['push',route])});"
                : `import {DICTIONARIES} from ${JSON.stringify(`${root.replaceAll("\\", "/")}apps/web/src/lib/i18n/dictionaries.ts`)};
               export const useI18n = () => ({t: DICTIONARIES[window.locale || 'en']});`,
          loader: "js",
          resolveDir: root,
        }));
      },
    },
  ],
});
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: "chrome" }),
});
let failed = 0;
async function check(name, run) {
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error(error.message));
  try {
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await run(page);
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}: ${error.message}`);
  } finally {
    await page.close();
  }
}
const mount = (page, kind, options) =>
  page.evaluate(({ kind, options }) => window.mount(kind, options), { kind, options });
const events = (page) => page.evaluate(() => window.events);
async function answer(page, title, index = 0) {
  await page.waitForFunction((index) => window.requests.length > index, index);
  await page.evaluate(
    ({ title, index }) =>
      window.requests[index].resolve([
        { kind: "asset", items: [{ id: title, title, route: `/${title}` }], truncated: false },
      ]),
    { title, index },
  );
  await page.getByText(title, { exact: true }).waitFor();
}
try {
  await check("章节提取确认可见，取消不提交，接受提交选中章节", async (page) => {
    await mount(page, "chapters");
    await page.getByRole("checkbox").first().check();
    await page.getByRole("button", { name: /Extract events/ }).click();
    const accept = page.getByRole("button", { name: "Confirm", exact: true });
    await accept.waitFor({ timeout: 3000 });
    assert.deepEqual(await events(page), []);
    await page.getByRole("button", { name: "Cancel", exact: true }).last().click();
    assert.deepEqual(await events(page), []);
    await page.getByRole("button", { name: /Extract events/ }).click();
    await accept.click();
    assert.deepEqual(await events(page), [["mutate", ["c1"]]]);
  });
  await check("搜索正常导航与关闭", async (page) => {
    await mount(page, "search");
    await page.locator("input").fill("alpha");
    await answer(page, "Alpha");
    await page.keyboard.press("Enter");
    assert.deepEqual(await events(page), [
      ["push", "/Alpha"],
      ["open", false],
    ]);
  });
  await check("新查询等待期间不得操作旧结果", async (page) => {
    await mount(page, "search");
    await page.locator("input").fill("alpha");
    await answer(page, "Alpha");
    await page.locator("input").fill("beta");
    await page.keyboard.press("Enter");
    assert.deepEqual(await events(page), []);
    assert.equal(await page.getByText("Alpha", { exact: true }).count(), 0);
    await answer(page, "Beta", 1);
    await page.getByText("Beta", { exact: true }).click();
    assert.deepEqual(await events(page), [
      ["push", "/Beta"],
      ["open", false],
    ]);
  });
  await check("项目切换不得复用旧结果", async (page) => {
    await mount(page, "search");
    await page.locator("input").fill("alpha");
    await answer(page, "Alpha");
    await mount(page, "search", { projectId: "p2" });
    await page.keyboard.press("Enter");
    assert.deepEqual(await events(page), []);
  });
  await check("晚到响应不覆盖新搜索且失败后可重试", async (page) => {
    await mount(page, "search");
    await page.locator("input").fill("alpha");
    await page.waitForFunction(() => window.requests.length === 1);
    await page.locator("input").fill("beta");
    await answer(page, "Beta", 1);
    await page.evaluate(() =>
      window.requests[0].resolve([
        { kind: "asset", items: [{ id: "old", title: "Old", route: "/old" }] },
      ]),
    );
    assert.equal(await page.getByText("Old", { exact: true }).count(), 0);
    await page.locator("input").fill("fail");
    await page.waitForFunction(() => window.requests.length === 3);
    await page.evaluate(() => window.requests[2].reject(new Error("network")));
    await page.getByText("Search is temporarily unavailable.").waitFor();
    await page.locator("input").fill("retry");
    await answer(page, "Retry", 3);
  });
  for (const locale of ["en", "zh", "ja"]) {
    await check(`${locale} 搜索选词不导航，选词后回车正常`, async (page) => {
      await page.evaluate((locale) => {
        window.locale = locale;
      }, locale);
      await mount(page, "search");
      await page.locator("input").dispatchEvent("compositionstart");
      for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) {
        await page
          .locator("input")
          .dispatchEvent("keydown", { key, isComposing: true, bubbles: true });
      }
      await page
        .locator("input")
        .dispatchEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true });
      assert.deepEqual(await events(page), []);
      await page.locator("input").dispatchEvent("compositionend");
      await page.keyboard.press("Enter");
      assert.deepEqual(await events(page), [
        ["push", "/recent"],
        ["open", false],
      ]);
    });
    for (const tags of [[], ["Existing"]]) {
      await check(`${locale} 标签选词保留草稿 tags=${tags.length}`, async (page) => {
        await page.evaluate((locale) => {
          window.locale = locale;
        }, locale);
        await mount(page, "tags", { tags });
        const input = page.locator("input");
        await input.dispatchEvent("compositionstart");
        await input.fill("角色");
        await input.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
        await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true });
        assert.deepEqual(await events(page), []);
        assert.equal(await input.inputValue(), "角色");
        await input.dispatchEvent("compositionend");
        await input.press("Enter");
        assert.deepEqual(await events(page), ["角色"]);
        await input.press("Enter");
        assert.deepEqual(await events(page), ["角色"]);
      });
    }
  }
  await check("确认正常接受", async (page) => {
    await mount(page, "confirm");
    await page.evaluate(() => {
      void window.ask("first");
    });
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    assert.deepEqual(await events(page), [["first", true]]);
  });
  await check("重复确认拒绝新请求且保留原请求", async (page) => {
    await mount(page, "confirm");
    await page.evaluate(() => {
      void window.ask("first");
      void window.ask("second");
    });
    assert.deepEqual(await events(page), [["second", false]]);
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    assert.deepEqual(await events(page), [
      ["second", false],
      ["first", true],
    ]);
  });
  await check("卸载取消未决确认", async (page) => {
    await mount(page, "confirm");
    await page.evaluate(() => {
      void window.ask("first");
    });
    await page.getByText("first", { exact: true }).waitFor();
    await mount(page, "empty");
    assert.deepEqual(await events(page), [["first", false]]);
  });
  await check("pending 遮罩不得取消", async (page) => {
    await mount(page, "pending");
    const buttons = page.getByRole("button");
    for (const button of await buttons.all()) assert.equal(await button.isDisabled(), true);
    await buttons.first().evaluate((button) => button.click());
    assert.deepEqual(await events(page), []);
  });
} finally {
  await browser.close();
}
console.log(`UI_OPERATION_REGRESSION failures=${failed}`);
process.exitCode = failed ? 1 : 0;
