/**
 * agent-memory pins 读取：会话行尚未建立时返回空分页而不是 404。
 *
 * 为什么 mock owner：被测的是路由对 `listContextPins` 失败码的映射，不是钉的存储；
 * 失败文案与 owner 保持一致（`Agent session not found` / `Episode not found`）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pinsResult: null as unknown,
}));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) => ({ id: projectId, userId: "owner" }),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "owner" }));
vi.mock("@/lib/server/agentArchive", () => ({
  listAgentArchiveChunks: () => ({}),
  readAgentArchiveChunk: () => ({}),
  searchAgentArchive: () => ({}),
}));
vi.mock("@/lib/server/dataObjects/decisionCommands", () => ({
  confirmDecisionCandidate: () => ({}),
  deleteConfirmedDecision: () => ({}),
  deleteDecisionCandidate: () => ({}),
  editDecisionCandidate: () => ({}),
  listConfirmedDecisions: () => ({}),
  listDecisionCandidates: () => ({}),
  rejectDecisionCandidate: () => ({}),
}));
vi.mock("@/lib/server/dataObjects/contextPinCommands", () => ({
  deleteContextPin: () => ({}),
  listContextPins: () => h.pinsResult,
  pinContextMessage: () => ({}),
  unpinContextMessage: () => ({}),
  updateContextPin: () => ({}),
}));

import { GET } from "./route";

const params = { params: Promise.resolve({ projectId: "p1" }) };
const pinsRequest = () =>
  new Request("http://localhost/api/projects/p1/agent-memory?resource=pins&sessionId=ses_new");

function failure(code: string, message: string) {
  return { ok: false, code, message, retryable: false };
}

describe("GET agent-memory?resource=pins", () => {
  beforeEach(() => {
    h.pinsResult = null;
  });

  it("会话行尚未建立时返回空分页 200", async () => {
    h.pinsResult = failure("not_found", "Agent session not found");
    const response = await GET(pinsRequest(), params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.pins).toMatchObject({
      items: [],
      total: 0,
      hasMore: false,
      nextOffset: null,
    });
  });

  it("剧集不存在仍是 404", async () => {
    h.pinsResult = failure("not_found", "Episode not found");
    const response = await GET(pinsRequest(), params);
    expect(response.status).toBe(404);
  });

  it("其他领域错误保持原状", async () => {
    h.pinsResult = failure("invalid_input", "sessionId is required");
    const response = await GET(pinsRequest(), params);
    expect(response.status).toBe(400);
  });
});
