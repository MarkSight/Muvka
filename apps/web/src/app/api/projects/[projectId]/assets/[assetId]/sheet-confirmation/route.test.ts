import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(async () => ({ id: "p" }) as { id: string } | null),
  readCharacterSheetStatus: vi.fn(),
  confirmCharacterSheet: vi.fn(),
  resetCharacterSheetConfirmation: vi.fn(),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/dataObjects/assetCommands", () => ({
  readCharacterSheetStatus: mocks.readCharacterSheetStatus,
  confirmCharacterSheet: mocks.confirmCharacterSheet,
  resetCharacterSheetConfirmation: mocks.resetCharacterSheetConfirmation,
}));

import { DELETE, GET, POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "p", assetId: "ast_c" }) };
const status = { confirmed: true, imagePath: "sheet.png" };

describe("character sheet confirmation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "p" });
  });

  it("项目不可见时三个方法都回 404 且不碰命令", async () => {
    mocks.requireProject.mockResolvedValue(null);
    for (const handler of [GET, POST, DELETE]) {
      const response = await handler(new Request("http://x"), ctx);
      expect(response.status).toBe(404);
    }
    expect(mocks.readCharacterSheetStatus).not.toHaveBeenCalled();
    expect(mocks.confirmCharacterSheet).not.toHaveBeenCalled();
    expect(mocks.resetCharacterSheetConfirmation).not.toHaveBeenCalled();
  });

  it("GET 读取状态，POST 确认，DELETE 重置", async () => {
    mocks.readCharacterSheetStatus.mockReturnValue({ ok: true, value: status });
    mocks.confirmCharacterSheet.mockReturnValue({ ok: true, value: status });
    mocks.resetCharacterSheetConfirmation.mockReturnValue({
      ok: true,
      value: { confirmed: false, imagePath: "sheet.png" },
    });
    expect(await (await GET(new Request("http://x"), ctx)).json()).toEqual({ sheet: status });
    expect(await (await POST(new Request("http://x"), ctx)).json()).toEqual({ sheet: status });
    expect(await (await DELETE(new Request("http://x"), ctx)).json()).toEqual({
      sheet: { confirmed: false, imagePath: "sheet.png" },
    });
  });

  it("命令失败映射到状态码", async () => {
    mocks.confirmCharacterSheet.mockReturnValue({ ok: false, code: "invalid_input", message: "m" });
    expect((await POST(new Request("http://x"), ctx)).status).toBe(400);
    mocks.confirmCharacterSheet.mockReturnValue({ ok: false, code: "not_found", message: "m" });
    const response = await POST(new Request("http://x"), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});
