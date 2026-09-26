/**
 * regression: 界面操作状态边界（2026-09-07）
 *
 * 在真实 Chromium 里挂载生产组件，守住操作状态边界：搜索的迟到响应与跨项目响应、IME 组合期间的
 * 按键、确认框的重复请求与卸载取消、pending 遮罩不可关闭、章节提取的确认流程。
 * 复盘与原始失败：docs/fixlog/20260907-ui-operation-review.md（回退修复时 failures=15）。
 *
 * 进程角色：手工运行的回归脚本，不接 CI。`PLAYWRIGHT_MODULE_PATH` 指向已安装的 playwright 包；
 * `CHROME_PATH` 可指定浏览器，缺省用 channel: chrome。退出码：有用例失败为 1，并在 stdout 打印
 * `UI_OPERATION_REGRESSION failures=<n>`。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// 经 web 包再经 vitest/vite 解析 esbuild：脚本本身不声明这些依赖，版本与仓库保持一份。
const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const requireVitest = createRequire(requireWeb.resolve("vitest/package.json"));
const requireVite = createRequire(requireVitest.resolve("vite/package.json"));
const { build } = requireVite("esbuild");
const { chromium } = requireWeb(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
// 用 esbuild 现打一个 IIFE 测试 bundle：入口字符串把组件挂到 window.mount，
// 只在内存里输出（write: false），不落盘、不改仓库源码。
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
        // novel/page.tsx 里的 ChaptersSheet 没有导出；只在测试 bundle 中给源码补一行 export，
        // 仓库源文件不动。
        builder.onLoad({ filter: /novel[\\/]page\.tsx$/ }, (args) => ({
          contents: `${readFileSync(args.path, "utf8")}\nexport {ChaptersSheet};`,
          loader: "tsx",
        }));
        // query 与流式 hook 换成固定返回值的桩：这里验证的是操作状态，不验证取数。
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
        // 网络层与 router 换成受控边界：api 只把请求压进 window.requests 等用例手动 resolve，
        // 所以「迟到响应」「旧响应」能在测试里被精确制造；i18n 用真实 dictionaries.ts，
        // 以覆盖多语言的按键处理分支。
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
/**
 * 跑一个用例：每条用例一个全新 page，注入 bundle 后执行 `run`。
 *
 * 用例失败只累加计数并打印 `FAIL`，不中断后面的用例——一次运行能看到全部回归。
 * `pageerror` 单独打到 stderr，用于区分「页面抛异常」与「断言失败」。
 */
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
/**
 * 应答第 `index` 个挂起的搜索请求，并等到结果文案渲染出来。
 *
 * `index` 按发起顺序数：用例靠它分别应答旧查询与新查询，制造迟到/乱序响应场景。
 */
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
  // 三种语言都跑：IME 与选词判定跟输入法实现和本地化文案都相关，只测一种会漏分支。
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
    // 空标签与已有标签两种草稿状态：追加到已有标签时更容易把草稿清掉，两条都要守。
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
// 汇总行给人工与调用方读；退出码只反映有用例失败。
console.log(`UI_OPERATION_REGRESSION failures=${failed}`);
process.exitCode = failed ? 1 : 0;
