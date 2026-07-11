import { projectChange } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  type DomainErrorCode,
  createOperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

describe("data object command contracts", () => {
  it("preserves operation context fields", () => {
    expect(
      createOperationContext({
        projectId: "prj_1",
        actor: "agent",
        source: "agent_tool",
        operationId: "op_1",
        expectedVersion: 3,
      }),
    ).toEqual({
      projectId: "prj_1",
      actor: "agent",
      source: "agent_tool",
      operationId: "op_1",
      expectedVersion: 3,
    });
  });

  it("rejects blank operation identifiers", () => {
    expect(() =>
      createOperationContext({ actor: "user", source: "api", operationId: "  " }),
    ).toThrow("operationId");
  });

  it("builds a distinguishable success result", () => {
    const change = projectChange("assets", { projectId: "prj_1", objectId: "ast_1" });
    expect(domainSuccess({ id: "ast_1" }, [change, change], { version: 2, reused: false })).toEqual(
      {
        ok: true,
        value: { id: "ast_1" },
        changes: [change],
        version: 2,
        reused: false,
      },
    );
  });

  it.each<DomainErrorCode>([
    "not_found",
    "invalid_input",
    "version_conflict",
    "invalid_transition",
  ])("builds stable domain error branch %s", (code) => {
    expect(domainFailure(code, "failed", { retryable: code === "version_conflict" })).toEqual({
      ok: false,
      code,
      message: "failed",
      retryable: code === "version_conflict",
    });
  });
});
