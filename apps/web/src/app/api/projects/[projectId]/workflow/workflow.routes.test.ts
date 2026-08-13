import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("workflow API route contracts", () => {
  it("keeps session GET/PUT on the existing project guard and settings owner", () => {
    const source = read("./session/route.ts");
    expect(source).toContain("requireProject(projectId)");
    expect(source).toContain("readWorkflowSession");
    expect(source).toContain("writeWorkflowSession");
    expect(source).toContain("WorkflowSessionSchema.partial()");
  });

  it("exposes deterministic todo and search adapters without introducing new storage", () => {
    const todo = read("./todo/route.ts");
    const search = read("./search/route.ts");
    expect(todo).toContain("computeWorkflowTodo");
    expect(todo).toContain("session.trackModeByEpisode");
    expect(search).toContain("searchWorkflowObjects");
    expect(search).toContain('searchParams.get("q")');
    expect(search).not.toContain("CREATE TABLE");
  });
});
