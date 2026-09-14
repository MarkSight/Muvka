// @vitest-environment node

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ResourceBudgetError,
  decodeBase64WithinBudget,
  readResponseBytes,
  writeResponseToFile,
} from "./resourceBudget";

describe("resource budgets", () => {
  it("accepts the byte boundary and rejects one byte over", async () => {
    await expect(readResponseBytes(new Response("1234"), 4)).resolves.toEqual(
      new TextEncoder().encode("1234"),
    );
    await expect(readResponseBytes(new Response("12345"), 4)).rejects.toBeInstanceOf(
      ResourceBudgetError,
    );
  });

  it("rejects declared oversized responses before buffering", async () => {
    const response = new Response("x", { headers: { "content-length": "100" } });
    await expect(readResponseBytes(response, 10)).rejects.toMatchObject({
      code: "resource_too_large",
      maxBytes: 10,
    });
  });

  it("streams within the byte budget and removes a rejected partial file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "markartland-budget-"));
    const accepted = join(dir, "accepted.bin");
    await expect(writeResponseToFile(new Response("1234"), accepted, 4)).resolves.toBe(4);
    await expect(readFile(accepted, "utf8")).resolves.toBe("1234");

    const rejected = join(dir, "rejected.bin");
    await expect(writeResponseToFile(new Response("12345"), rejected, 4)).rejects.toBeInstanceOf(
      ResourceBudgetError,
    );
    await expect(readFile(rejected)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("bounds base64 before and after decoding", () => {
    expect(decodeBase64WithinBudget(Buffer.from("1234").toString("base64"), 4).toString()).toBe(
      "1234",
    );
    expect(() => decodeBase64WithinBudget(Buffer.from("12345").toString("base64"), 4)).toThrow(
      ResourceBudgetError,
    );
  });
});
