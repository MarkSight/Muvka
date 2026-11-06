/**
 * 试生成交换记录器：包装注入的 fetch，只留脱敏后的摘要。
 *
 * 不触网：被包装的 fetch 是返回预设 `Response` 的替身；断言记录内容与上限，
 * 并确认调用方拿到的响应体没有被记录过程消耗。
 */
import { describe, expect, it } from "vitest";
import { createExchangeRecorder } from "./providerExchangeRecorder";

const SECRET = "sk-live-abcdef123456";

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("createExchangeRecorder", () => {
  it("records redacted request and response, and leaves the response readable for the caller", async () => {
    const recorder = createExchangeRecorder(
      async () => json({ id: "job_1", echoed: `key ${SECRET}`, prompt: "a calm lake" }),
      { secrets: [SECRET] },
    );
    const res = await recorder.fetch("https://api.example.com/v1/jobs?api_key=zzzz&n=1", {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "a calm lake", apiKey: SECRET }),
    });
    expect(await res.json()).toMatchObject({ id: "job_1" });

    const { exchanges, omitted } = await recorder.snapshot();
    expect(omitted).toBe(0);
    expect(exchanges).toHaveLength(1);
    const [entry] = exchanges as Array<Record<string, any>>;
    expect(entry).toMatchObject({ seq: 1, phase: "submit", method: "POST", status: 200 });
    expect(entry?.url).toBe("https://api.example.com/v1/jobs?api_key=[redacted]&n=1");
    expect(entry?.request.headers.authorization).toBe("[redacted]");
    expect(entry?.request.headers["content-type"]).toBe("application/json");
    expect(entry?.request.body).toEqual({ prompt: "a calm lake", apiKey: "[redacted]" });
    expect(entry?.response.body).toEqual({
      id: "job_1",
      echoed: "key [redacted]",
      prompt: "a calm lake",
    });
    expect(JSON.stringify(exchanges)).not.toContain(SECRET);
  });

  it("records only size and type for binary bodies and for oversized or non-text responses", async () => {
    const big = "x".repeat(300 * 1024);
    const recorder = createExchangeRecorder(
      async (url) =>
        String(url).endsWith("/big")
          ? new Response(big, { headers: { "content-type": "text/plain" } })
          : new Response(new Uint8Array(1024), {
              headers: { "content-type": "video/mp4", "content-length": "1024" },
            }),
      { secrets: [] },
    );
    await recorder.fetch("https://api.example.com/upload", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(2048),
    });
    const bigResponse = await recorder.fetch("https://api.example.com/big");
    expect((await bigResponse.text()).length).toBe(big.length);
    const { exchanges } = await recorder.snapshot();
    const [upload, large] = exchanges as Array<Record<string, any>>;
    expect(upload?.request.body).toEqual({ bytes: 2048, contentType: "application/octet-stream" });
    expect(upload?.response.body).toEqual({ bytes: 1024, contentType: "video/mp4" });
    expect(large?.response.body).toMatchObject({ truncated: true, contentType: "text/plain" });
  });

  it("records failures with a redacted message and rethrows the original error", async () => {
    const failure = new TypeError(`connect failed for ${SECRET}`);
    const recorder = createExchangeRecorder(
      async () => {
        throw failure;
      },
      { secrets: [SECRET] },
    );
    await expect(recorder.fetch("https://api.example.com/x")).rejects.toBe(failure);
    const { exchanges } = await recorder.snapshot();
    expect(exchanges[0]).toMatchObject({
      seq: 1,
      error: { message: "connect failed for [redacted]" },
    });
  });

  it("keeps the first five and last five exchanges, counts the rest, and caps the total size", async () => {
    const recorder = createExchangeRecorder(async () => json({ pad: "p".repeat(6000) }), {
      secrets: [],
    });
    for (let i = 0; i < 14; i++) {
      await recorder.fetch(`https://api.example.com/poll/${i}`, { method: "GET" });
    }
    const { exchanges, omitted } = await recorder.snapshot();
    const seqs = (exchanges as Array<{ seq: number }>).map((entry) => entry.seq);
    expect(omitted).toBe(14 - exchanges.length);
    expect(seqs.slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(seqs.at(-1)).toBe(14);
    expect(Buffer.byteLength(JSON.stringify(exchanges))).toBeLessThanOrEqual(64 * 1024);
    for (const entry of exchanges) {
      expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(8 * 1024);
    }
  });
});
