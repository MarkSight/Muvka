/**
 * 项目数据地图守卫（D-1108）：每张 schema 表恰好分类一次；纳入项目包的表必须声明全部 ID / 路径 / 状态类列；
 * 外键只能留在包内或显式声明；媒体引用列指向真实的文本 / JSON 列。
 * 新表忘了登记、新路径列忘了声明媒体引用，这里会红。
 */
import * as dbSchema from "@muvka/db";
import { getTableColumns, is } from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { PROJECT_DATA_MAP, projectMediaRefColumns } from "./registry";

const tables = Object.entries(dbSchema).filter(([, value]) => is(value, SQLiteTable)) as [
  string,
  SQLiteTable,
][];
const ID_LIKE = /(^id$|_id$|_ids$|_path$|_paths$|_ref$|_refs$|_reference$|state$|status$)/;

function tableByName(name: string): SQLiteTable {
  const found = tables.find(([key]) => key === name);
  if (!found) throw new Error(`unknown table ${name}`);
  return found[1];
}

function includeColumns(name: string): Readonly<Record<string, unknown>> {
  const policy = PROJECT_DATA_MAP[name];
  if (policy?.mode !== "include") throw new Error(`${name} is not include`);
  return policy.columns;
}

describe("D-1108 数据地图覆盖", () => {
  it("每张 schema 表恰好分类一次，且没有指向不存在表的条目", () => {
    expect(Object.keys(PROJECT_DATA_MAP).sort()).toEqual(tables.map(([name]) => name).sort());
  });

  it("本期新增表按设计分类", () => {
    expect(PROJECT_DATA_MAP.mediaCandidateSources?.mode).toBe("include");
    expect(PROJECT_DATA_MAP.referenceBreakdowns?.mode).toBe("include");
    expect(PROJECT_DATA_MAP.referenceBreakdownShots?.mode).toBe("include");
    expect(PROJECT_DATA_MAP.storyboardReferenceSuggestions?.mode).toBe("include");
    expect(PROJECT_DATA_MAP.agentQueuedInputs?.mode).toBe("exclude");
    expect(PROJECT_DATA_MAP.providerTrials?.mode).toBe("global");
    expect(PROJECT_DATA_MAP.approvalEvents?.mode).toBe("exclude");
  });

  it("非 include 表都写明理由", () => {
    for (const [name, policy] of Object.entries(PROJECT_DATA_MAP)) {
      if (policy.mode === "include") continue;
      expect(policy.reason.length, name).toBeGreaterThan(1);
    }
  });
});

describe("D-1108 include 表的列声明", () => {
  const included = Object.entries(PROJECT_DATA_MAP).filter(([, p]) => p.mode === "include");

  it("声明的列都是真实存在的列", () => {
    for (const [name] of included) {
      const real = new Set(Object.keys(getTableColumns(tableByName(name))));
      for (const column of Object.keys(includeColumns(name))) {
        expect(real.has(column), `${name}.${column}`).toBe(true);
      }
    }
  });

  it("ID / 路径 / 状态类列必须声明角色", () => {
    for (const [name] of included) {
      const declared = includeColumns(name);
      for (const [prop, column] of Object.entries(getTableColumns(tableByName(name)))) {
        if (!ID_LIKE.test(column.name)) continue;
        expect(declared[prop], `${name}.${prop} 未声明列角色`).toBeDefined();
      }
    }
  });

  it("每张 include 表有项目归属列，主键列声明为 pk", () => {
    for (const [name] of included) {
      const columns = includeColumns(name);
      // projects 自身没有项目归属列：它的主键就是项目 id，导入时写进项目壳。
      if (name !== "projects") expect(Object.values(columns), name).toContain("project");
      if (name === "mediaCandidateSources") continue;
      expect(Object.values(columns), name).toContain("pk");
    }
  });

  it("外键只留在包内：目标是 include 表则声明 ref，目标在包外则必须声明为全局引用、媒体版本、置空或重置", () => {
    const includeSqlNames = new Map(
      included.map(([name]) => [getTableConfig(tableByName(name)).name, name]),
    );
    for (const [name] of included) {
      const table = tableByName(name);
      const declared = includeColumns(name);
      const props = new Map(
        Object.entries(getTableColumns(table)).map(([prop, column]) => [column.name, prop]),
      );
      for (const fk of getTableConfig(table).foreignKeys) {
        const ref = fk.reference();
        const prop = props.get(ref.columns[0]?.name ?? "");
        const role = prop ? declared[prop] : undefined;
        const target = getTableConfig(ref.foreignTable).name;
        const label = `${name}.${prop} -> ${target}`;
        expect(role, label).toBeDefined();
        if (role === "project" || role === "pk") continue;
        if (includeSqlNames.has(target)) {
          expect(role, label).toEqual({ ref: includeSqlNames.get(target) });
        } else {
          const allowed =
            role === "owner_user" ||
            role === "media_version" ||
            role === "ref_excluded" ||
            role === "reset" ||
            (typeof role === "object" && role !== null && "refGlobal" in role);
          expect(allowed, label).toBe(true);
        }
      }
    }
  });

  it("ref / refGlobal 的目标表存在且分类合理", () => {
    for (const [name] of included) {
      for (const role of Object.values(includeColumns(name))) {
        if (typeof role !== "object" || role === null) continue;
        if ("ref" in role && role.ref !== "poly") {
          expect(PROJECT_DATA_MAP[role.ref as string]?.mode, `${name} ref ${role.ref}`).toBe(
            "include",
          );
        }
        if ("refGlobal" in role) {
          expect(PROJECT_DATA_MAP[role.refGlobal as string], `${name} refGlobal`).toBeDefined();
        }
      }
    }
  });
});

describe("D-1108 媒体引用列", () => {
  it("路径类列（_path / _paths）都声明为媒体引用或显式重置", () => {
    for (const [name, policy] of Object.entries(PROJECT_DATA_MAP)) {
      if (policy.mode !== "include") continue;
      for (const [prop, column] of Object.entries(getTableColumns(tableByName(name)))) {
        if (!/(_path|_paths)$/.test(column.name)) continue;
        const role = policy.columns[prop];
        const ok =
          role === "reset" || (typeof role === "object" && role !== null && "mediaRef" in role);
        expect(ok, `${name}.${prop}`).toBe(true);
      }
    }
  });

  it("媒体引用列落在文本或 JSON 列上，依赖的同行列存在", () => {
    for (const { table, column, spec } of projectMediaRefColumns()) {
      const columns = getTableColumns(tableByName(table));
      const real = columns[column];
      expect(real, `${table}.${column}`).toBeDefined();
      expect(["string", "json"]).toContain(real?.dataType);
      if (typeof spec.kind === "object") expect(columns[spec.kind.byColumn]).toBeDefined();
      if (spec.onlyWhen) expect(columns[spec.onlyWhen.column]).toBeDefined();
    }
  });

  it("确认设定图、蒙版 / 标记来源与拉片代表帧都在媒体引用列里", () => {
    const keys = projectMediaRefColumns().map((c) => `${c.table}.${c.column}`);
    expect(keys).toContain("assets.sheetConfirmedImagePath");
    expect(keys).toContain("mediaCandidateSources.sourceRef");
    expect(keys).toContain("referenceBreakdownShots.keyframeRef");
  });
});

describe("D-1112 在途状态归一口径", () => {
  const runStates = Object.entries(PROJECT_DATA_MAP).flatMap(([name, policy]) =>
    policy.mode === "include"
      ? Object.entries(policy.columns).flatMap(([column, role]) =>
          typeof role === "object" && "runState" in role
            ? [{ name, column, ...role.runState }]
            : [],
        )
      : [],
  );

  it("每个 runState 列的 inflight 非空且 to 不在其中", () => {
    for (const { name, column, inflight, to } of runStates) {
      expect(inflight.length, `${name}.${column}`).toBeGreaterThan(0);
      expect(inflight, `${name}.${column}`).not.toContain(to);
    }
  });

  it("候选表补齐远端在途值并落 failed，业务对象在途回到 idle，交付时间线保持 cancelled", () => {
    const pick = (name: string, column: string) =>
      runStates.find((r) => r.name === name && r.column === column);
    for (const name of ["videoCandidates", "mediaCandidates"]) {
      const r = pick(name, "state");
      expect(r?.to, name).toBe("failed");
      expect([...(r?.inflight ?? [])].sort(), name).toEqual(
        ["abandoned_pending", "generating", "queued", "remote_pending"].sort(),
      );
    }
    expect(pick("assets", "generationState")?.to).toBe("idle");
    expect(pick("videoTracks", "state")?.to).toBe("idle");
    expect(pick("chapters", "writeState")?.to).toBe("idle");
    expect(pick("deliveryTimelines", "status")?.to).toBe("cancelled");
  });

  it("视频候选远端引用列都清空", () => {
    const columns = includeColumns("videoCandidates");
    expect(columns.remoteProviderId).toBe("reset");
    expect(columns.remoteJobId).toBe("reset");
  });
});
