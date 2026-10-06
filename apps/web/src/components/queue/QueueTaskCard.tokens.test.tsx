/**
 * QueueTaskCard 的状态五态渲染与 token 迁移契约（T-E04-F08-017，
 * `docs/design-rules/DESIGN.md` §2.4 / §5.1 / §5.2）。
 *
 * D-006 把每个生成对象的状态呈现收敛到五态（queued 中性 / running 橙 / awaiting 青 /
 * succeeded 绿 / failed 红），`cancelled` 按中性三级处理。队列卡是用户读状态的地方，所以本文件
 * 钉住每个状态落在哪一组 token 上。
 * 渲染方式与 `GlobalQueueWidget.test.tsx` 一致，用 `renderToStaticMarkup`：断言打在输出的类名上，
 * 行为契约（哪个状态出现哪些动作）留在 `GlobalQueueWidget.test.tsx`。
 * 来源：`docs/design-rules/DESIGN.md`；token 单一来源 `apps/web/src/app/tokens.css`。
 * fixture：`task()` 给一份最小可用任务行，`startTime`/`createdAt` 固定 1000（epoch 毫秒）让渲染
 * 结果稳定；断言只读类名，不依赖这些取值。
 */

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type QueueTask, QueueTaskCard } from "./QueueTaskCard";

function task(overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    id: "task-1",
    projectId: "project-1",
    type: "video_generation",
    relatedObject: { kind: "video_track", id: "track-1" },
    model: "model",
    description: "Generate video",
    state: "running",
    startTime: 1_000,
    endTime: null,
    failureReason: null,
    retryCount: 0,
    createdAt: 1_000,
    thumbnailPath: null,
    ...overrides,
  };
}

/**
 * 取状态 chip 的组类：在渲染结果里匹配 `chip inline-flex items-center gap-1` 开头的 class 属性，
 * 组类由 `StateChip` 的 `GROUP_CLASSES` 给出、色值在 `tokens.css`。
 * 匹配不到就直接抛错——返回 `undefined` 会被断言当成「不相等」，反而盖住渲染失败。
 */
function chipClassFor(state: QueueTask["state"]): string {
  const html = renderToStaticMarkup(<QueueTaskCard task={task({ state })} />);
  const match = html.match(/class="chip inline-flex items-center gap-1 ([^"]+)"/);
  if (!match) throw new Error(`no state chip rendered for state=${state}`);
  return match[1]!;
}

describe("QueueTaskCard state five-state tokens (§2.4 D-006)", () => {
  // 队列行的 `state` 是共享的 TaskState 联合（`packages/shared/src/enums.ts`）：
  // pending | running | succeeded | failed | cancelled 五种取值。
  it("renders pending (queued) as the neutral chip — no status color", () => {
    expect(chipClassFor("pending")).toBe("bg-chip text-fg-subtle");
  });

  it("renders running as the running (orange) chip", () => {
    expect(chipClassFor("running")).toBe("bg-status-running-soft text-status-running-fg");
  });

  it("renders succeeded as the success (green) chip", () => {
    expect(chipClassFor("succeeded")).toBe("bg-status-success-soft text-status-success-fg");
  });

  it("renders failed as the danger (red) chip", () => {
    expect(chipClassFor("failed")).toBe("bg-status-danger-soft text-status-danger-fg");
  });

  it("renders cancelled as neutral tertiary (§2.4: distinguished by copy, not color)", () => {
    expect(chipClassFor("cancelled")).toBe("bg-chip text-fg-subtle");
  });

  it("never gives two different states the same color group", () => {
    const groups = new Map([
      ["pending", "neutral"],
      ["running", "running"],
      ["succeeded", "success"],
      ["failed", "danger"],
      ["cancelled", "neutral"],
    ]);
    const classes = new Map<string, string[]>();
    for (const state of groups.keys() as Iterable<QueueTask["state"]>) {
      const cls = chipClassFor(state);
      classes.set(cls, [...(classes.get(cls) ?? []), state]);
    }
    // pending 与 cancelled 按 D-006 有意共用中性处理；其余三个各占一个独立色组。
    expect(classes.get("bg-chip text-fg-subtle")?.sort()).toEqual(["cancelled", "pending"]);
    expect(classes.get("bg-status-running-soft text-status-running-fg")).toEqual(["running"]);
    expect(classes.get("bg-status-success-soft text-status-success-fg")).toEqual(["succeeded"]);
    expect(classes.get("bg-status-danger-soft text-status-danger-fg")).toEqual(["failed"]);
  });
});

describe("QueueTaskCard card chrome token migration (§5.1 / §5.2)", () => {
  it("uses the container radius and the border-line slot on the card frame", () => {
    const html = renderToStaticMarkup(<QueueTaskCard task={task()} />);
    expect(html).toContain("rounded-xl border border-line");
    expect(html).not.toContain("border-edge");
  });

  it("renders compact actions through the btn-ghost/btn-xs primitive, not ad-hoc padding", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard task={task()} onCancel={() => undefined} onNavigate={() => undefined} />,
    );
    expect(html).toContain("btn-ghost btn-xs");
    expect(html).not.toContain("px-2 py-1 text-xs");
  });

  it("colors the delete action with the danger status token, not a raw palette class", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard
        task={task({ state: "failed", failureReason: "provider failed" })}
        onDelete={() => undefined}
      />,
    );
    expect(html).toContain("text-status-danger-fg");
    expect(html).not.toMatch(/text-red-\d/);
  });
});

describe("QueueTaskCard 窄屏失败卡布局（D-094）", () => {
  const failed = () =>
    renderToStaticMarkup(
      <QueueTaskCard
        task={task({
          state: "failed",
          description: "Generate storyboard image: 1-1",
          failureReason: "reference_capacity_insufficient",
        })}
        onRetry={() => undefined}
        onDelete={() => undefined}
        onNavigate={() => undefined}
      />,
    );

  it("卡片允许换行，动作列在窄屏落到内容下方，不把内容挤成一字宽", () => {
    const html = failed();
    expect(html).toMatch(/<article[^>]*class="[^"]*\bflex-wrap\b/);
    expect(html).toContain("max-sm:w-full");
  });

  it("内容列有最小基准宽度（basis），失败原因正常断行", () => {
    const html = failed();
    expect(html).toMatch(/class="min-w-0 flex-1 basis-[^"]*"/);
    expect(html).toMatch(/class="[^"]*\bbreak-words\b[^"]*"[^>]*>\s*<details/);
  });

  it("标题允许两行 line-clamp-2 且长词可断开", () => {
    const html = failed();
    expect(html).toMatch(/class="[^"]*line-clamp-2[^"]*break-words[^"]*"/);
  });
});
