import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import {
  makeRouteKitDb,
  projectContext,
  seedAudioVersion,
} from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { getSoundEntry, registerSoundEntry } from "@/lib/server/dataObjects/soundLibraryCommands";
import { DELETE } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-sound-delete-"));
const ctx = (projectId: string, entryId: string) => ({
  params: Promise.resolve({ projectId, entryId }),
});
let db: MarkArtLandDb;

function register(projectId: string) {
  const result = registerSoundEntry(db, projectContext(projectId), {
    mediaVersionId: seedAudioVersion(db, dataRoot, `snd_${projectId}`),
    layer: "sfx",
    category: "sfx.door",
    source: "user_recorded",
    license: { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

describe("DELETE sound-library/[entryId]", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目 404；别的项目的条目 404 且不受影响", async () => {
    const mine = register("prj_1");
    const theirs = register("prj_3");
    expect((await DELETE(new Request("http://x"), ctx("prj_2", mine.id))).status).toBe(404);
    expect((await DELETE(new Request("http://x"), ctx("prj_1", theirs.id))).status).toBe(404);
    const stillActive = getSoundEntry(db, projectContext("prj_3"), theirs.id);
    expect(stillActive.ok && stillActive.value.state).toBe("active");
  });

  it("停用条目（软删除），重复删除幂等", async () => {
    const entry = register("prj_1");
    const response = await DELETE(new Request("http://x"), ctx("prj_1", entry.id));
    expect(response.status).toBe(200);
    expect((await response.json()).entry).toMatchObject({ id: entry.id, state: "retired" });
    const again = await DELETE(new Request("http://x"), ctx("prj_1", entry.id));
    expect(again.status).toBe(200);
  });
});
