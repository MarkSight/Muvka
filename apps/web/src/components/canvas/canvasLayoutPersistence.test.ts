import { describe, expect, it, vi } from "vitest";
import { createLayoutWriter } from "./canvasLayoutPersistence";

describe("regression: 布局写入丢失（2026-09-11）", () => {
  it("位置 checkpoint 和偏好交替保存后互不覆盖", async () => {
    let stored: Record<string, unknown> = { future: true, positions: { a: { x: 1, y: 2 } } };
    const writer = createLayoutWriter({
      read: async () => stored,
      write: async (blob) => {
        stored = blob;
        return { ok: true };
      },
    });
    writer.queue({ view: { mode: "graph" } });
    await writer.flush();
    writer.queue({ positions: { b: { x: 3, y: 4 } }, viewport: { x: 10, y: 10, scale: 1 } });
    await writer.flush();
    expect(stored).toMatchObject({
      future: true,
      view: { mode: "graph" },
      positions: { a: { x: 1, y: 2 }, b: { x: 3, y: 4 } },
    });
  });
  it("失败保留待写数据，重试合并后来的输入", async () => {
    const onError = vi.fn();
    const write = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ok: true });
    const writer = createLayoutWriter({ read: async () => ({}), write, onError });
    writer.queue({ positions: { a: { x: 1, y: 2 } } });
    await expect(writer.flush()).rejects.toThrow("offline");
    writer.queue({ view: { mode: "graph" } });
    await writer.flush();
    expect(write.mock.calls[1]?.[0]).toMatchObject({
      positions: { a: { x: 1, y: 2 } },
      view: { mode: "graph" },
    });
    expect(onError).toHaveBeenCalledOnce();
  });
  it("写入中再次 flush 必须等上一笔完成", async () => {
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    const write = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await wait;
      active--;
      return { ok: true as const };
    });
    const writer = createLayoutWriter({ read: async () => ({}), write });
    writer.queue({ first: true });
    const first = writer.flush();
    await Promise.resolve();
    await Promise.resolve();
    writer.queue({ second: true });
    const second = writer.flush();
    release();
    await Promise.all([first, second]);
    expect(peak).toBe(1);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
