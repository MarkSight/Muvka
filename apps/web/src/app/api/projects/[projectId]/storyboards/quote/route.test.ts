import { makeVoiceDb } from "@/lib/server/__fixtures__/voiceWorkerKit";
import { balance } from "@/lib/server/commerce";
import { providerConfigs, storyboards, tasks } from "@muvka/db";
import { expect, it, vi } from "vitest";
import { POST } from "./route";

const context = vi.hoisted(() => ({ db: null as ReturnType<typeof makeVoiceDb> | null }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => context }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "usr_1" }));

it("quotes the charged dialogue characters and distinguishes personal billing without placing an order", async () => {
  const model = "Qwen3-TTS-12Hz-1.7B-Base";
  const db = makeVoiceDb([{ id: "qwen3-tts-base-local", models: [model] }]);
  context.db = db;
  try {
    db.insert(storyboards)
      .values({
        id: "shot",
        projectId: "prj_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
        videoDesc: { dialogue: [{ line: "  明天见  " }, { line: "再见" }, { line: " " }] },
      })
      .run();
    const quote = async () => {
      const response = await POST(
        new Request("http://localhost", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ storyboardIds: ["shot", "shot", "other"], kind: "tts", model }),
        }),
        { params: Promise.resolve({ projectId: "prj_1" }) },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await quote()).toMatchObject({
      units: 5,
      credits: 5,
      balance: 100000,
      personal: false,
      models: [model],
    });
    db.update(providerConfigs).set({ userId: "usr_1" }).run();
    expect(await quote()).toMatchObject({ credits: 0, personal: true });
    expect(balance(db, "usr_1")).toBe(100000);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  } finally {
    context.db = null;
    db.$client.close();
  }
});
