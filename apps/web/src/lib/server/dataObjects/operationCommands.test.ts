import { join } from "node:path";
import { createDb, projects, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  type CreateWorkflowInput,
  addOperation,
  createWorkflow,
  deleteOperation,
  linkOperations,
  updateOperation,
} from "./operationCommands";

const migrationsFolder = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  return db;
}

describe("operationCommands", () => {
  describe("createWorkflow", () => {
    it("creates a new workflow definition", () => {
      const db = fixture();
      const result = createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        label: "Test Workflow",
        description: "A test workflow",
        requestId: "req_1",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.workflow.id).toBe("wf_01");
      expect(result.value.workflow.projectId).toBe("prj_1");
      expect(result.value.workflow.revision).toBe(0);
      expect(result.value.workflow.state).toBe("draft");
      expect(result.value.reused).toBe(false);
    });

    it("is idempotent for the same workflowId", () => {
      const db = fixture();
      const first = createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      expect(first.ok).toBe(true);

      const second = createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_2",
      });
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.value.reused).toBe(true);
        expect(second.value.workflow.id).toBe("wf_01");
      }
    });

    it("rejects a non-existent project", () => {
      const db = fixture();
      const result = createWorkflow(db, {
        projectId: "prj_missing",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
      }
    });

    it("rejects invalid input (empty workflowId)", () => {
      const db = fixture();
      const result = createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "",
        requestId: "req_1",
      } as CreateWorkflowInput);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid_input");
      }
    });
  });

  describe("addOperation", () => {
    it("adds an operation node to a workflow", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });

      const result = addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        label: "Generate Image",
        requestId: "req_2",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.operation.id).toBe("op_01");
      expect(result.value.operation.category).toBe("operation");
      expect(result.value.operation.kind).toBe("image.generate");
      expect(result.value.revision).toBe(0);
      expect(result.value.reused).toBe(false);
    });

    it("is idempotent for the same operationId within a workflow", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const second = addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_3",
      });
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.value.reused).toBe(true);
      }
    });

    it("rejects adding to a non-existent workflow", () => {
      const db = fixture();
      const result = addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_missing",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_1",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
      }
    });

    it("validates kind against category", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });

      const result = addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_bad",
        category: "workflow",
        kind: "image.generate",
        requestId: "req_2",
      });
      expect(result.ok).toBe(false);
    });
  });

  describe("updateOperation", () => {
    it("updates an operation with CAS", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        label: "Original",
        requestId: "req_2",
      });

      const result = updateOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        expectedRevision: 0,
        label: "Updated Label",
        requestId: "req_3",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.operation.label).toBe("Updated Label");
      expect(result.value.revision).toBe(1);
    });

    it("rejects stale revision (CAS conflict)", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const result = updateOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        expectedRevision: 5,
        label: "Should Fail",
        requestId: "req_3",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("stale_revision");
      }
    });

    it("rejects update of non-existent operation", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });

      const result = updateOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_missing",
        expectedRevision: 0,
        label: "Nope",
        requestId: "req_2",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
      }
    });
  });

  describe("linkOperations", () => {
    it("creates an edge between two nodes", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_source",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_target",
        category: "operation",
        kind: "compose",
        requestId: "req_3",
      });

      const result = linkOperations(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        edgeId: "edge_01",
        type: "depends_on",
        sourceNodeId: "op_source",
        targetNodeId: "op_target",
        requestId: "req_4",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.edge.id).toBe("edge_01");
      expect(result.value.edge.type).toBe("depends_on");
      expect(result.value.edge.sourceNodeId).toBe("op_source");
      expect(result.value.edge.targetNodeId).toBe("op_target");
    });

    it("rejects self-loop edges", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const result = linkOperations(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        edgeId: "edge_self",
        type: "depends_on",
        sourceNodeId: "op_01",
        targetNodeId: "op_01",
        requestId: "req_3",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid_input");
      }
    });

    it("rejects edges to non-existent nodes", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_source",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const result = linkOperations(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        edgeId: "edge_bad",
        type: "depends_on",
        sourceNodeId: "op_source",
        targetNodeId: "op_missing",
        requestId: "req_3",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
      }
    });

    it("is idempotent for the same edgeId", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_a",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_b",
        category: "operation",
        kind: "compose",
        requestId: "req_3",
      });

      const first = linkOperations(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        edgeId: "edge_01",
        type: "depends_on",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        requestId: "req_4",
      });
      expect(first.ok).toBe(true);

      const second = linkOperations(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        edgeId: "edge_01",
        type: "depends_on",
        sourceNodeId: "op_a",
        targetNodeId: "op_b",
        requestId: "req_5",
      });
      expect(second.ok).toBe(true);
    });
  });

  describe("deleteOperation", () => {
    it("archives an operation with CAS", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const result = deleteOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        expectedRevision: 0,
        requestId: "req_3",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.operationId).toBe("op_01");
    });

    it("rejects delete with stale revision", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });
      addOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        category: "operation",
        kind: "image.generate",
        requestId: "req_2",
      });

      const result = deleteOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_01",
        expectedRevision: 5,
        requestId: "req_3",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("stale_revision");
      }
    });

    it("rejects delete of non-existent operation", () => {
      const db = fixture();
      createWorkflow(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        requestId: "req_1",
      });

      const result = deleteOperation(db, {
        projectId: "prj_1",
        workflowId: "wf_01",
        operationId: "op_missing",
        expectedRevision: 0,
        requestId: "req_2",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("reference_unavailable");
      }
    });
  });
});
