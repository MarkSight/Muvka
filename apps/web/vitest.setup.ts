// 自动生产策略的产品默认是「自动」；测试默认钉回逐项人工确认的旧语义，让既有断言保持确定性。
// 要验证自动模式的测试在临时库里写 `settings.automation_policy` 行（见
// `src/lib/server/automationPolicy.test.ts`），不依赖进程级默认。
process.env.MUVKA_AUTOMATION_MODE ??= "review";

import { URL as NodeUrl } from "node:url";

// jsdom 30 replaces the process-global URL constructor. Under Node 25 its
// constructor resolves a file:// import.meta.url base against the document
// origin, turning repository paths into http://localhost URLs. Source and
// migration contract tests must retain Node's file-URL semantics.
Object.defineProperty(globalThis, "URL", {
  configurable: true,
  writable: true,
  value: NodeUrl,
});

// jsdom缺少原生dialog生命周期；只模拟属性/事件，键盘焦点圈定另由浏览器验证。
if (typeof HTMLDialogElement !== "undefined") {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function () {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event("close"));
    };
  }
}
