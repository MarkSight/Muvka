import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 视觉一致性面板的验收（T-E06-F03-036）：制作页要按资产/分镜/视频轨逐行显示
 * 实际发出去的引用、每个载体覆盖的主体、被裁掉的 optional 项、视觉 gate 状态
 * （含 warn/unavailable/legacy）、基于 hash 的 stale 原因与最小重生入口，以及
 * 「保持」与「替换」两种重生的区别。
 *
 * 边界：这里不计算任何 hash、相似度或容量 —— 面板只渲染 owner 给出的事实和稳定 code。
 * 最后一条用例按源码文本断言 production/page.tsx 里三个 tab 的 panel 接线：页面是超大
 * 客户端组件，渲染它要备齐整套查询与 SSE，接线这类结构事实用源码断言更直接。
 * 来源 docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-006 结构化镜头状态、
 * D-009 CarrierPlan 与能力准入、D-014 生成后视觉证据 gate、D-015 失效传播）。
 */

const harness = vi.hoisted(() => ({
  items: [] as unknown[],
  queryState: "ready" as "ready" | "loading" | "error",
  dictionary: {} as Record<string, string>,
  requests: [] as Array<{ path: string; method: string; json: unknown }>,
  responses: [] as Array<{ ok: boolean; status?: number; body?: Record<string, unknown> }>,
  invalidations: [] as unknown[][],
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: "en", t: harness.dictionary, setLocale: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (config: { enabled?: boolean; queryFn?: () => unknown }) => {
    if (config.enabled !== false) void config.queryFn?.();
    return {
      data: harness.queryState === "ready" ? { items: harness.items } : undefined,
      isLoading: harness.queryState === "loading",
      isError: harness.queryState === "error",
    };
  },
  useQueryClient: () => ({
    invalidateQueries: ({ queryKey }: { queryKey: unknown[] }) => {
      harness.invalidations.push(queryKey);
    },
  }),
}));

vi.mock("@/lib/api", () => ({
  api: vi.fn(async () => ({ items: harness.items })),
  requestJson: vi.fn(async (path: string, options?: { method?: string; json?: unknown }) => {
    harness.requests.push({
      path,
      method: options?.method ?? "POST",
      json: options?.json ?? null,
    });
    const next = harness.responses.shift() ?? { ok: true };
    return next.ok
      ? { ok: true, data: {} }
      : { ok: false, failure: { status: next.status ?? 409, body: next.body ?? null } };
  }),
}));

import {
  VisualContinuityItemCard,
  VisualContinuityPanel,
} from "@/components/production/VisualContinuityPanel";
import {
  VISUAL_CONTINUITY_LABELS,
  codeText,
  visualContinuityLabel,
} from "@/components/production/visualContinuityPresentation";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import {
  VISUAL_CONTINUITY_DESIGN_CODES,
  VISUAL_CONTINUITY_READ_CODES,
  type VisualContinuityCandidateFact,
  type VisualContinuityItemFacts,
  type VisualContinuityItemView,
  projectVisualContinuityItem,
} from "@/lib/server/visualContinuityView";

// ── fixtures：owner 形状的事实，这里不计算任何 hash ───────────────────────

function gate(
  status: VisualContinuityCandidateFact["gate"]["status"],
  overrides: Partial<VisualContinuityCandidateFact["gate"]> = {},
): VisualContinuityCandidateFact["gate"] {
  return {
    status,
    stale: false,
    runId: `run-${status}`,
    runStatus: status === "pass" ? "pass" : status === "fail" ? "fail" : "unchecked",
    sourceFingerprint: "source-fingerprint",
    expectedFingerprint: "expected-fingerprint",
    manual: null,
    policyVersion: "continuity-policy-v1",
    evidenceVersion: "continuity-evidence-v1",
    ...overrides,
  };
}

function candidate(
  overrides: Partial<VisualContinuityCandidateFact> = {},
): VisualContinuityCandidateFact {
  return {
    candidateId: "candidate-a",
    state: "succeeded",
    selected: false,
    createdAt: 1_000,
    gate: gate("pass"),
    sent: [],
    mode: "reference",
    reductions: [],
    stale: null,
    ...overrides,
  };
}

function facts(overrides: Partial<VisualContinuityItemFacts> = {}): VisualContinuityItemFacts {
  return {
    targetKind: "asset",
    targetId: "asset-a",
    label: "林岚",
    closure: { status: "available", materials: [] },
    candidates: [],
    blocked: null,
    ...overrides,
  };
}

const SERVICE_FACTS: VisualContinuityItemFacts = facts({
  closure: {
    status: "available",
    materials: [
      {
        materialId: "mat_scene",
        semanticRole: "scene",
        modality: "image",
        subjectIds: ["scene-station"],
        required: true,
        contentHash: "hash-scene",
        order: 0,
      },
      {
        materialId: "mat_lin",
        semanticRole: "identity",
        modality: "image",
        subjectIds: ["char-lin"],
        required: true,
        contentHash: "hash-lin",
        order: 1,
      },
      {
        materialId: "mat_key",
        semanticRole: "prop",
        modality: "image",
        subjectIds: ["prop-key"],
        required: false,
        contentHash: "hash-key",
        order: 2,
      },
    ],
  },
  candidates: [
    candidate({
      candidateId: "candidate-selected",
      selected: true,
      createdAt: 2_000,
      sent: [
        {
          materialId: "mat_scene",
          semanticRole: "scene",
          providerRole: "reference_image_1",
          contentHash: "hash-scene",
          order: 0,
        },
        {
          materialId: "mat_lin",
          semanticRole: "identity",
          providerRole: "reference_image_2",
          contentHash: "hash-lin",
          order: 1,
        },
      ],
      stale: {
        status: "stale",
        reasons: ["material_changed"],
        frozen: false,
        changedMaterialIds: ["mat_lin"],
        removedMaterialIds: [],
        addedMaterialIds: [],
        unverifiableMaterialIds: [],
        frontier: [
          {
            kind: "asset",
            id: "asset-lin",
            reason: "material_source",
            materialIds: ["mat_lin"],
            reasons: ["material_changed"],
          },
        ],
      },
    }),
    candidate({
      candidateId: "candidate-failed",
      selected: false,
      createdAt: 500,
      gate: gate("fail", { runStatus: "fail", runId: "run-fail" }),
      sent: null,
    }),
  ],
});

const SERVICE_VIEW = projectVisualContinuityItem(SERVICE_FACTS);

function view(overrides: Partial<VisualContinuityItemView> = {}): VisualContinuityItemView {
  return {
    ...SERVICE_VIEW,
    candidates: SERVICE_VIEW.candidates.map((entry) => ({ ...entry })),
    carriers: SERVICE_VIEW.carriers.map((entry) => ({ ...entry })),
    ...overrides,
  };
}

function actions(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    preserveIdentity: vi.fn(async () => ({ ok: true })),
    replaceIdentity: vi.fn(async () => ({ ok: true })),
    regenerate: vi.fn(async () => ({ ok: true })),
    selectCandidate: vi.fn(async () => ({ ok: true })),
    ...overrides,
  } as unknown as Parameters<typeof VisualContinuityItemCard>[0]["actions"];
}

/**
 * 共享 ConfirmDialog 的遮罩本身也是一个带取消文案的按钮，所以破坏性确认要点
 * 面板上那个真实按钮（列表里的最后一个）。
 */
function confirmDialogCancel(): HTMLElement {
  const matches = screen.getAllByRole("button", { name: DICTIONARIES.en.cancel });
  return matches[matches.length - 1] as HTMLElement;
}

function confirmDialogAccept(): HTMLElement {
  return screen.getByRole("button", { name: DICTIONARIES.en.confirmAction });
}

/**
 * 面板会先取可选的字典键，取不到就退回稳定的机器 token；断言用同一套解析，
 * 因此 i18n owner 是否已经补上译文都不影响本套用例成立。
 */
function label(name: keyof typeof VISUAL_CONTINUITY_LABELS): string {
  const entry = VISUAL_CONTINUITY_LABELS[name];
  return visualContinuityLabel(DICTIONARIES.en, entry.key, entry.token);
}

function code(code: string): string {
  return codeText(DICTIONARIES.en, code);
}

describe("Production 视觉一致性闭环（引用覆盖/质量/stale）", () => {
  beforeEach(() => {
    harness.items = [SERVICE_VIEW];
    harness.queryState = "ready";
    harness.dictionary = DICTIONARIES.en;
    harness.requests.length = 0;
    harness.responses.length = 0;
    harness.invalidations.length = 0;
  });

  afterEach(() => cleanup());

  // ── 读模型投影：gate / stale / 载体 / reduction ─────────────────────────

  it.each(["pass", "manual", "warn", "unavailable", "fail", "legacy_unverifiable"] as const)(
    "投影 %s gate 状态并保留候选证据",
    (status) => {
      const projected = projectVisualContinuityItem(
        facts({ candidates: [candidate({ gate: gate(status), selected: true })] }),
      );
      expect(projected.gateStatus).toBe(status);
      expect(projected.candidates[0]?.gateStatus).toBe(status);
      expect(projected.candidates[0]?.expectedFingerprint).toBe("expected-fingerprint");
    },
  );

  it("记录实发载体、未承载 required subject 与 optional reduction", () => {
    const projected = projectVisualContinuityItem(SERVICE_FACTS);
    const scene = projected.carriers.find((carrier) => carrier.materialId === "mat_scene");
    const lin = projected.carriers.find((carrier) => carrier.materialId === "mat_lin");
    const key = projected.carriers.find((carrier) => carrier.materialId === "mat_key");

    expect(scene?.carrier).toBe("reference");
    expect(scene?.sent?.providerRole).toBe("reference_image_1");
    expect(lin?.carrier).toBe("reference");
    expect(lin?.sent?.contentHash).toBe("hash-lin");
    // 该素材是可选且冻结请求里没有它：记为一次 reduction。
    expect(key?.carrier).toBe("not_carried");
    expect(key?.reduced).toBe(true);
    expect(projected.reductions).toEqual([
      { materialId: "mat_key", semanticRole: "prop", reason: null },
    ]);
    expect(projected.codes).toContain("optional_material_reduced");
    expect(projected.codes).toContain("reduction_reason_unrecorded");
    expect(projected.uncheckedRequiredSubjectIds).toEqual([]);
    expect(projected.stale?.changedMaterialIds).toEqual(["mat_lin"]);
    expect(projected.regeneration[0]?.id).toBe("asset-lin");
  });

  it("required material 未实发且无 frame carrier 时上报 not carried 与 subject", () => {
    const projected = projectVisualContinuityItem(
      facts({
        candidates: [
          candidate({
            selected: true,
            sent: [
              {
                materialId: "mat_scene",
                semanticRole: "scene",
                providerRole: "reference_image_1",
                contentHash: "hash-scene",
                order: 0,
              },
            ],
          }),
        ],
        closure: {
          status: "available",
          materials: [
            {
              materialId: "mat_lin",
              semanticRole: "identity",
              modality: "image",
              subjectIds: ["char-lin"],
              required: true,
              contentHash: "hash-lin",
              order: 1,
            },
          ],
        },
      }),
    );
    expect(projected.carriers[0]?.carrier).toBe("not_carried");
    expect(projected.uncheckedRequiredSubjectIds).toEqual(["char-lin"]);
    expect(projected.codes).toContain("sent_carrier_missing");
  });

  it("keyframe carrier 存在时不冒充 required material 已实发", () => {
    const projected = projectVisualContinuityItem(
      facts({
        candidates: [
          candidate({
            selected: true,
            mode: "first",
            sent: [
              {
                materialId: "shot-1",
                semanticRole: "first_frame",
                providerRole: "first_frame",
                contentHash: "hash-keyframe",
                order: 0,
              },
            ],
          }),
        ],
        closure: {
          status: "available",
          materials: [
            {
              materialId: "mat_lin",
              semanticRole: "identity",
              modality: "image",
              subjectIds: ["char-lin"],
              required: true,
              contentHash: "hash-lin",
              order: 1,
            },
          ],
        },
      }),
    );
    expect(projected.carriers[0]?.carrier).toBe("keyframe_discharge_unverified");
    expect(projected.codes).not.toContain("sent_carrier_missing");
  });

  it("仅在冻结 snapshot 的主体覆盖证明匹配时将 required material 记为 keyframe 携带", () => {
    const projected = projectVisualContinuityItem(
      facts({
        candidates: [
          candidate({
            selected: true,
            mode: "first",
            sent: [
              {
                materialId: "shot-1",
                semanticRole: "first_frame",
                providerRole: "first_frame",
                contentHash: "hash-keyframe",
                subjectIds: ["char-lin"],
                order: 0,
              },
            ],
            continuity: {
              source: "carrier_plan",
              requiredSubjects: ["char-lin"],
              coverage: [{ subjectId: "char-lin", kind: "keyframe", keyframeId: "shot-1" }],
              dischargedByKeyframe: ["mat_lin"],
              keyframeCarrier: {
                storyboardId: "shot-1",
                role: "first_frame",
                contentHash: "hash-keyframe",
                subjectIds: ["char-lin"],
              },
              optionalReductions: [],
            },
          }),
        ],
        closure: {
          status: "available",
          materials: [
            {
              materialId: "mat_lin",
              semanticRole: "identity",
              modality: "image",
              subjectIds: ["char-lin"],
              required: true,
              contentHash: "hash-lin",
              order: 1,
            },
          ],
        },
      }),
    );
    expect(projected.carriers[0]?.carrier).toBe("keyframe");
    expect(projected.codes).not.toContain("sent_carrier_missing");
  });

  it("无可读 snapshot 时标记 legacy/unverifiable 并提供 repair，而不是 pass", () => {
    const projected = projectVisualContinuityItem(
      facts({
        candidates: [
          candidate({
            selected: true,
            sent: null,
            gate: gate("legacy_unverifiable", { runId: null, sourceFingerprint: null }),
            stale: {
              status: "unverifiable",
              reasons: ["no_snapshot"],
              frozen: false,
              changedMaterialIds: [],
              removedMaterialIds: [],
              addedMaterialIds: [],
              unverifiableMaterialIds: [],
              frontier: [],
            },
          }),
        ],
      }),
    );
    expect(projected.gateStatus).toBe("legacy_unverifiable");
    expect(projected.legacy).toBe(true);
    expect(projected.repair).toEqual({ available: true, kind: "legacy_backfill" });
    expect(projected.codes).toContain("unverifiable_legacy");
    expect(projected.codes).toContain("no_visual_evidence");
    expect(projected.carriers.some((carrier) => carrier.carrier === "not_carried")).toBe(false);
  });

  it("stale gate fingerprint 使候选不可选（替换基准的乐观守卫）", () => {
    const projected = projectVisualContinuityItem(
      facts({
        candidates: [
          candidate({
            selected: true,
            gate: gate("unavailable", { stale: true, runStatus: "stale" }),
          }),
        ],
      }),
    );
    expect(projected.candidates[0]?.selection).toBe("blocked");
    expect(projected.codes).toContain("visual_gate_stale");
    expect(projected.codes).toContain("visual_gate_confirmation_required");
  });

  it("warn/unavailable 需要 strict 确认，fail 永不可选", () => {
    const warn = projectVisualContinuityItem(
      facts({ candidates: [candidate({ gate: gate("warn") })] }),
    );
    const failed = projectVisualContinuityItem(
      facts({ candidates: [candidate({ gate: gate("fail") })] }),
    );
    expect(warn.candidates[0]?.selection).toBe("confirmation_required");
    expect(warn.codes).toContain("visual_gate_confirmation_required");
    expect(failed.candidates[0]?.selection).toBe("blocked");
    expect(failed.codes).toContain("candidate_visual_mismatch");
  });

  it("闭包/能力阻塞透传稳定 code 而不在 UI 计算", () => {
    const projected = projectVisualContinuityItem(
      facts({
        closure: {
          status: "unavailable",
          code: "reference_unavailable",
          message: "required continuity reference is unavailable",
        },
        blocked: {
          code: "reference_capacity_insufficient",
          detail: "reference_capacity_insufficient: required closure does not fit reference mode",
        },
      }),
    );
    expect(projected.closureCode).toBe("reference_unavailable");
    expect(projected.blocked?.code).toBe("reference_capacity_insufficient");
    expect(projected.codes).toContain("reference_capacity_insufficient");
    expect(projected.codes).toContain("closure_unavailable");
  });

  // ── 渲染：六种 gate 状态、reduction、stale、候选行 ──────────────────────

  it.each(["pass", "manual", "warn", "unavailable", "fail", "legacy_unverifiable"] as const)(
    "真实渲染 %s gate 芯片且只有 pass 使用绿色",
    (status) => {
      const { container } = render(
        <VisualContinuityItemCard
          item={view({ gateStatus: status, codes: [] })}
          actions={actions()}
        />,
      );
      const chip = container.querySelector(`[data-gate-chip="${status}"]`);
      expect(chip).not.toBeNull();
      expect(chip?.className).toContain("chip");
      // §2.4 / D-006：状态色改用登记过的 success token，「绿」指 success 三元组，
      // 代码里不再留原始 emerald 调色板类名。
      expect(chip?.className.includes("status-success")).toBe(status === "pass");
      expect(chip?.getAttribute("aria-label")).toContain(label("gateHeading"));
    },
  );

  it("渲染 required/optional 主体、实发载体身份与 optional reduction 原因", () => {
    render(<VisualContinuityItemCard item={view()} actions={actions()} />);
    const list = screen.getByRole("article");
    expect(within(list).getAllByText(label("required")).length).toBe(2);
    expect(within(list).getAllByText(label("optional")).length).toBe(1);
    // provider 角色是内部 token：可见文字走语义角色译文，原值只留在 data 属性
    expect(list.querySelector("[data-provider-role='reference_image_1']")).not.toBeNull();
    expect(list.querySelector("[data-provider-role='reference_image_2']")).not.toBeNull();
    expect(list.textContent).not.toContain("reference_image_");
    const reduction = list.querySelector("[data-reduction-material-id='mat_key']");
    expect(reduction).not.toBeNull();
    expect(reduction?.textContent).toContain(code("reduction_reason_unrecorded"));
    const carriers = list.querySelectorAll("[data-carrier]");
    expect(carriers.length).toBe(3);
    expect(list.querySelector("[data-carrier='reference']")).not.toBeNull();
  });

  it("stale 原因、变更 materialId 与最小重生 frontier 可见", () => {
    render(<VisualContinuityItemCard item={view()} actions={actions()} />);
    const card = screen.getByRole("article");
    expect(card.getAttribute("data-gate-status")).toBe("pass");
    expect(card.querySelector("[data-stale-chip='stale']")).not.toBeNull();
    expect(card.querySelector("[data-stale-reason='material_changed']")).not.toBeNull();
    const changed = card.querySelector("[data-changed-materials='true']");
    // id 不作可见文字，留在 data 属性并可一键复制（F-124）
    expect(changed?.getAttribute("data-material-ids")).toBe("mat_lin");
    expect(changed?.textContent).not.toContain("mat_lin");
    const frontier = card.querySelector("[data-regeneration='true']");
    const node = frontier?.querySelector("[data-regeneration-node='asset:asset-lin']");
    expect(node?.getAttribute("data-material-ids")).toBe("mat_lin");
    expect(frontier?.textContent).not.toContain("asset-lin");
  });

  it("失败 candidate 保持可见、显示 mismatch code 且不可选", () => {
    render(<VisualContinuityItemCard item={view()} actions={actions()} />);
    const card = screen.getByRole("article");
    const row = card.querySelector("[data-candidate-id='candidate-failed']");
    expect(row).not.toBeNull();
    expect(row?.getAttribute("data-selection")).toBe("blocked");
    expect(row?.textContent).toContain(code("candidate_visual_mismatch"));
    const select = within(row as HTMLElement).getByRole("button", {
      name: new RegExp(label("selectCandidate")),
    });
    expect(select).toBeDisabled();
    expect(row?.querySelector("[data-select-blocked='blocked']")).not.toBeNull();
  });

  it("legacy 行不显示绿色通过并提供 repair/upgrade 入口", () => {
    render(
      <VisualContinuityItemCard
        item={view({
          gateStatus: "legacy_unverifiable",
          legacy: true,
          repair: { available: true, kind: "legacy_backfill" },
        })}
        actions={actions()}
      />,
    );
    const card = screen.getByRole("article");
    expect(card.getAttribute("data-legacy")).toBe("true");
    expect(card.querySelector("[data-legacy-note='true']")).not.toBeNull();
    const chip = card.querySelector("[data-gate-chip='legacy_unverifiable']");
    expect(chip?.className.includes("status-success")).toBe(false);
    const repair = screen.getByRole("button", { name: label("repairLegacy") });
    expect(repair).toBeEnabled();
  });

  it("capacity blocked 显示稳定 code 与可执行说明", () => {
    render(
      <VisualContinuityItemCard
        item={view({
          blocked: {
            code: "reference_capacity_insufficient",
            detail: "reference_capacity_insufficient: required closure does not fit reference mode",
          },
        })}
        actions={actions()}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-blocked-code")).toBe("reference_capacity_insufficient");
    // 摘要里是人话；原始 code 与服务端 detail 在「高级」折叠区
    expect(alert.textContent).toContain(code("reference_capacity_insufficient"));
    const detail = document.querySelector("details[data-advanced='true'] [data-blocked-detail]");
    // 服务端 detail 是自由文本，F-144 起收进「原文」折叠，点开才出现
    expect(detail?.textContent).not.toContain("does not fit reference mode");
    fireEvent.click(within(detail as HTMLElement).getByRole("button"));
    expect(detail?.textContent).toContain("does not fit reference mode");
  });

  // ── 动作：保持是默认，替换属危险操作并需二次确认 ────────────────────────

  it("保持形象是默认动作且只发送 preserve_identity", async () => {
    const preserveIdentity = vi.fn(async () => ({ ok: true as const }));
    const replaceIdentity = vi.fn(async () => ({ ok: true as const }));
    render(
      <VisualContinuityItemCard
        item={view()}
        actions={actions({ preserveIdentity, replaceIdentity })}
      />,
    );
    const preserve = screen.getByRole("button", { name: label("preserveIdentity") });
    const replace = screen.getByRole("button", { name: label("replaceIdentity") });
    // D-033：状态色不用于按钮，`.btn-danger` 只给确认删除；替换动作本身是普通动作，与保持同为 secondary，
    // 危险性由二次确认对话框承载。
    expect(preserve.className).not.toContain("btn-danger");
    expect(replace.className).not.toContain("btn-danger");
    expect(replace.className).toContain("btn-secondary");
    fireEvent.click(preserve);
    expect(preserveIdentity).toHaveBeenCalledTimes(1);
    expect(replaceIdentity).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: DICTIONARIES.en.confirmAction })).toBeNull();
  });

  it("替换基准需要二次确认，确认前不发送，确认后携带 expected candidate", async () => {
    const replaceIdentity = vi.fn(async () => ({ ok: true as const }));
    render(<VisualContinuityItemCard item={view()} actions={actions({ replaceIdentity })} />);

    fireEvent.click(screen.getByRole("button", { name: label("replaceIdentity") }));
    expect(replaceIdentity).not.toHaveBeenCalled();
    const confirmButton = confirmDialogAccept();
    // §5.2：破坏性确认按钮用登记过的 `.btn-danger` 变体（T-E03-F02-009 里取代了
    // 写死的 `bg-red-600`）。
    expect(confirmButton.className).toContain("btn-danger");

    fireEvent.click(confirmDialogCancel());
    expect(replaceIdentity).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: label("replaceIdentity") }));
    fireEvent.click(confirmDialogAccept());
    await vi.waitFor(() => expect(replaceIdentity).toHaveBeenCalledTimes(1));
    expect(replaceIdentity).toHaveBeenCalledWith("candidate-selected");
  });

  it("warn gate 候选选中前要求确认，未确认不产生选择请求", async () => {
    const selectCandidate = vi.fn(async () => ({ ok: true as const }));
    const warnView = view({
      candidates: [
        {
          ...SERVICE_VIEW.candidates[0]!,
          gateStatus: "warn",
          selection: "confirmation_required",
          codes: ["visual_gate_confirmation_required"],
        },
      ],
    });
    render(<VisualContinuityItemCard item={warnView} actions={actions({ selectCandidate })} />);
    const select = screen.getByLabelText(`${label("selectCandidate")} 1`);
    fireEvent.click(select);
    expect(selectCandidate).not.toHaveBeenCalled();
    fireEvent.click(confirmDialogCancel());
    expect(selectCandidate).not.toHaveBeenCalled();
    fireEvent.click(select);
    fireEvent.click(confirmDialogAccept());
    await vi.waitFor(() =>
      expect(selectCandidate).toHaveBeenCalledWith("candidate-selected", { confirmed: true }),
    );
  });

  // ── 容器：查询接线、真实请求载荷、冲突 ──────────────────────────────────

  it("按当前行查询并真实渲染卡片，跨 tab 的 kind/id 来自页面行", async () => {
    render(
      <VisualContinuityPanel projectId="project-a" kind="storyboard" targetIds={["shot-1"]} />,
    );
    const card = await screen.findByRole("article");
    expect(card.getAttribute("data-target-id")).toBe("asset-a");
    const { api } = await import("@/lib/api");
    await vi.waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        "/api/projects/project-a/visual-continuity?kind=storyboard&id=shot-1",
      ),
    );
  });

  it("保持形象/替换基准/legacy repair 发送带 expected candidate 的真实 payload", async () => {
    render(<VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />);
    const card = await screen.findByRole("article");

    fireEvent.click(within(card).getByRole("button", { name: label("preserveIdentity") }));
    await vi.waitFor(() => expect(harness.requests).toHaveLength(1));
    expect(harness.requests[0]).toEqual({
      path: "/api/projects/project-a/assets/generate",
      method: "POST",
      json: { assetIds: ["asset-a"], promptMode: "reuse", generationMode: "preserve_identity" },
    });

    await vi.waitFor(() =>
      expect(within(card).getByRole("button", { name: label("replaceIdentity") })).toBeEnabled(),
    );
    fireEvent.click(within(card).getByRole("button", { name: label("replaceIdentity") }));
    fireEvent.click(confirmDialogAccept());
    await vi.waitFor(() => expect(harness.requests).toHaveLength(2));
    expect(harness.requests[1]).toEqual({
      path: "/api/projects/project-a/assets/generate",
      method: "POST",
      json: {
        assetIds: ["asset-a"],
        promptMode: "reuse",
        generationMode: "replace_identity",
        confirmed: true,
        expectedSelectedCandidateId: "candidate-selected",
      },
    });
    expect(harness.invalidations.length).toBeGreaterThan(0);
  });

  it("expected candidate 冲突时显示冲突 code 且不静默换值重试", async () => {
    harness.responses.push({
      ok: false,
      status: 409,
      body: {
        code: "selected_candidate_changed",
        message: "selected candidate changed after replace_identity was confirmed",
      },
    });
    render(<VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />);
    const card = await screen.findByRole("article");
    fireEvent.click(within(card).getByRole("button", { name: label("replaceIdentity") }));
    fireEvent.click(confirmDialogAccept());

    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-action-error")).toBe("selected_candidate_changed");
    expect(harness.requests).toHaveLength(1);
    expect(
      (harness.requests[0]?.json as { expectedSelectedCandidateId: string })
        .expectedSelectedCandidateId,
    ).toBe("candidate-selected");
    // 失败的 expected 值要暴露出来，不得悄悄换一个值重试。
    expect(harness.requests.every((request) => request.method === "POST")).toBe(true);
  });

  it("无候选（legacy 空行）时不自动生成，只提供显式 repair", () => {
    render(
      <VisualContinuityItemCard
        item={view({
          candidates: [],
          effectiveCandidateId: null,
          legacy: true,
          repair: { available: true, kind: "legacy_backfill" },
          carriers: [],
          stale: null,
          gateStatus: "none",
        })}
        actions={actions()}
      />,
    );
    expect(screen.getByRole("button", { name: label("repairLegacy") })).toBeEnabled();
    expect(screen.getByRole("button", { name: label("replaceIdentity") })).toBeDisabled();
    expect(screen.queryByText(label("gatePass"))).toBeNull();
  });

  // ── 键盘 / a11y / 窄屏 ─────────────────────────────────────────────────

  it("键盘可达：真实 button/summary、可访问名称、无 click-only 元素与 tabindex 陷阱", () => {
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          blocked: { code: "reference_capacity_insufficient", detail: "server detail" },
        })}
        actions={actions()}
      />,
    );
    const card = screen.getByRole("article");
    expect(card.getAttribute("aria-labelledby")).toBeTruthy();
    expect(container.querySelector(`#${card.getAttribute("aria-labelledby")}`)).not.toBeNull();

    const buttons = screen.getAllByRole("button");
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const button of buttons) {
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("type")).toBe("button");
      expect(
        (button.textContent ?? "").trim().length + (button.getAttribute("aria-label") ?? "").length,
      ).toBeGreaterThan(0);
      // 被 block 的候选故意不可聚焦。
      if (button.hasAttribute("disabled")) continue;
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    // 密集证据放在原生 disclosure（summary/details）里，键盘本来就能操作。
    const summaries = card.querySelectorAll("summary");
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(card.querySelectorAll("[role='button']").length).toBe(0);
    expect(card.querySelectorAll("[tabindex='-1']").length).toBe(0);

    const selectedRow = card.querySelector(
      "[data-candidate-id='candidate-selected']",
    ) as HTMLElement;
    const select = within(selectedRow).getByRole("button", {
      name: new RegExp(label("selectCandidate")),
    });
    expect(select.getAttribute("aria-label")).toContain(label("selectCandidate"));
  });

  it("移动窄屏：单列网格、可换行芯片、长文本断行且无固定宽度", () => {
    render(<VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />);
    const section = screen.getByRole("region", { name: DICTIONARIES.en.continuityPanelAria });
    const grid = section.querySelector("div.grid");
    expect(grid?.className).toContain("grid-cols-1");
    expect(grid?.className).toContain("lg:grid-cols-2");
    const card = screen.getByRole("article");
    expect(card.className).toContain("min-w-0");
    expect(card.className).not.toMatch(/w-\[/);
    expect(card.querySelector("ul.flex-wrap")).not.toBeNull();
    // 长 id 已不作可见文字；剩下的长名字 / 服务端说明靠 break-words 断行
    expect(card.querySelectorAll("[class*='break-words']").length).toBeGreaterThan(0);
    expect(section.querySelector("[class*='flex-wrap']")).not.toBeNull();
  });

  // ── T-E05-F02-027：默认人话摘要，诊断收进「高级」 ─────────────────────────

  /** 去掉所有 <details>（含「高级」折叠区）后剩下的默认可见文本。 */
  function visibleTextOutsideDetails(container: HTMLElement): string {
    const clone = container.cloneNode(true) as HTMLElement;
    for (const node of clone.querySelectorAll("details")) node.remove();
    return clone.textContent ?? "";
  }

  it("默认不渲染原始诊断码与 id：它们只在「高级」折叠区里", () => {
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          blocked: {
            code: "reference_capacity_insufficient",
            detail: "reference_capacity_insufficient: required closure does not fit",
          },
        })}
        actions={actions()}
      />,
    );
    const visible = visibleTextOutsideDetails(container);
    for (const raw of [
      "sent_carrier_missing",
      "unverifiable_legacy",
      "visual_gate_stale",
      "no_visual_evidence",
      "reference_capacity_insufficient",
      "candidate-selected",
      "candidate-failed",
      "mat_lin",
      "does not fit",
    ]) {
      expect(visible).not.toContain(raw);
    }
    const advanced = container.querySelector("details[data-advanced='true']");
    expect(advanced).not.toBeNull();
    expect(advanced?.hasAttribute("open")).toBe(false);
    // 候选 id 不再是可见文字，只在 data 属性里
    expect(advanced?.textContent).not.toContain("candidate-selected");
    expect(advanced?.querySelector("[data-candidate-id='candidate-selected']")).not.toBeNull();
    fireEvent.click(
      within(advanced?.querySelector("[data-blocked-detail]") as HTMLElement).getByRole("button"),
    );
    expect(advanced?.textContent).toContain("does not fit");
    const badge = container.querySelector("[data-summary-badge]");
    expect(badge?.getAttribute("data-summary-badge")).toBe("blocked");
    expect(badge?.textContent?.trim()).not.toBe("");
  });

  it("新建对象显示「待验证」与下一步，不出现 legacy 说明和修复入口", () => {
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          candidates: [],
          effectiveCandidateId: null,
          legacy: false,
          pendingEvidence: true,
          repair: { available: false, kind: null },
          carriers: [],
          stale: null,
          gateStatus: "none",
          blocked: null,
          codes: ["pending_evidence"],
        })}
        actions={actions()}
      />,
    );
    const badge = container.querySelector("[data-summary-badge]");
    expect(badge?.getAttribute("data-summary-badge")).toBe("pending");
    expect(badge?.textContent).toContain(DICTIONARIES.en.visualContinuitySummaryPending);
    expect(container.querySelector("[data-next-step='true']")?.textContent).toContain(
      DICTIONARIES.en.visualContinuityNextPending,
    );
    expect(container.querySelector("[data-legacy-note='true']")).toBeNull();
    expect(screen.queryByRole("button", { name: label("repairLegacy") })).toBeNull();
    expect(visibleTextOutsideDetails(container)).not.toContain("pending_evidence");
  });

  it("最新结果覆盖旧失败：成功后不再有阻断提示，旧失败只出现在「高级」的历史里", () => {
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          blocked: null,
          blockedHistory: {
            code: "prompt_invalid_asset_aspect",
            detail: "prompt_invalid_asset_aspect: stale aspect words",
          },
          stale: null,
          candidates: [],
          effectiveCandidateId: null,
          pendingEvidence: true,
          legacy: false,
          repair: { available: false, kind: null },
          gateStatus: "none",
          codes: ["pending_evidence"],
        })}
        actions={actions()}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      container.querySelector("[data-summary-badge]")?.getAttribute("data-summary-badge"),
    ).not.toBe("blocked");
    expect(visibleTextOutsideDetails(container)).not.toContain("prompt_invalid_asset_aspect");
    const history = container.querySelector("details[data-advanced='true'] [data-history='true']");
    // F-144：原码只留 data-code，可见的是白话。
    expect(history?.querySelector("[data-code='prompt_invalid_asset_aspect']")).not.toBeNull();
    expect(history?.textContent).not.toContain("prompt_invalid_asset_aspect");
    expect(history?.textContent).toContain(DICTIONARIES.en.visualContinuityHistory);
  });

  it("缺视觉模型导致门禁 unavailable 时提示去设置里配置带视觉能力的文本模型", () => {
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          gateStatus: "unavailable",
          stale: null,
          blocked: null,
          candidates: SERVICE_VIEW.candidates.slice(0, 1).map((entry) => ({
            ...entry,
            selected: true,
            selection: "already_selected" as const,
            stale: false,
            gateStatus: "unavailable" as const,
          })),
          codes: ["visual_gate_confirmation_required", "visual_gate_unavailable"],
        })}
        actions={actions()}
      />,
    );
    const hint = container.querySelector("[data-vision-hint='true']");
    expect(hint?.textContent).toContain(DICTIONARIES.en.visualContinuityVisionHint);
    expect(visibleTextOutsideDetails(container)).not.toContain("visual_gate_unavailable");
  });

  it("候选还没被采用时摘要给出「采用候选」按钮，并走既有选择动作", async () => {
    const selectCandidate = vi.fn(async () => ({ ok: true as const }));
    const base = SERVICE_VIEW.candidates[0] as VisualContinuityItemView["candidates"][number];
    const adoptable = {
      ...base,
      candidateId: "candidate-adopt",
      selected: false,
      selection: "allowed" as const,
      stale: false,
      gateStatus: "pass" as const,
      codes: [],
    };
    const { container } = render(
      <VisualContinuityItemCard
        item={view({
          candidates: [adoptable],
          effectiveCandidateId: "candidate-adopt",
          gateStatus: "pass",
          stale: null,
          blocked: null,
          legacy: false,
          pendingEvidence: false,
          codes: [],
        })}
        actions={actions({ selectCandidate })}
      />,
    );
    expect(
      container.querySelector("[data-summary-badge]")?.getAttribute("data-summary-badge"),
    ).toBe("adopt");
    fireEvent.click(screen.getByRole("button", { name: DICTIONARIES.en.visualContinuityAdopt }));
    await Promise.resolve();
    expect(selectCandidate).toHaveBeenCalledWith("candidate-adopt", { confirmed: false });
  });

  it("加载与不可用分支使用既有 task feedback 原语文案", () => {
    harness.queryState = "loading";
    const loading = render(
      <VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />,
    );
    expect(loading.getByRole("region").textContent).toContain(DICTIONARIES.en.continuityLoading);
    loading.unmount();

    harness.queryState = "error";
    const failed = render(
      <VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />,
    );
    expect(failed.getByRole("region").textContent).toContain(DICTIONARIES.en.continuityUnavailable);
  });

  it("Production 页面保留三个 tab 的真实 panel 接线 tripwire", () => {
    const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    expect(source).toContain(
      'import { VisualContinuityPanel } from "@/components/production/VisualContinuityPanel"',
    );
    expect(source).toContain('kind="asset"');
    expect(source).toContain('kind="storyboard"');
    expect(source).toContain('kind="video_track"');
    expect(source).toContain("targetIds={assets.map((asset) => asset.id)}");
    expect(source).toContain("targetIds={rows.map((row) => row.id)}");
    expect(source).toContain("targetIds={tracks.map((track) => track.id)}");
  });
});

describe("「高级」区不露内部枚举与 id（F-124 / D-124）", () => {
  const RAW_TOKENS = [
    "video_track",
    "first_frame",
    "material_source",
    "identity",
    "ast_",
    "mat_",
    "succeeded",
  ];

  function advancedView(): VisualContinuityItemView {
    const base = view();
    return {
      ...base,
      targetKind: "video_track",
      carriers: [
        {
          materialId: "mat_first",
          semanticRole: "first_frame",
          modality: "image",
          subjectIds: ["ast_lin", "ast_ghost"],
          required: true,
          contentHash: "hash-first",
          carrier: "reference",
          sent: {
            materialId: "mat_first",
            semanticRole: "first_frame",
            providerRole: "first_frame",
            contentHash: "hash-first",
            order: 0,
          },
          reduced: false,
          reductionReason: null,
          addedSinceFreeze: false,
        },
        {
          materialId: "mat_future",
          semanticRole: "future_role" as never,
          modality: "image",
          subjectIds: [],
          required: false,
          contentHash: null,
          carrier: "not_carried",
          sent: null,
          reduced: true,
          reductionReason: null,
          addedSinceFreeze: false,
        },
      ] as unknown as VisualContinuityItemView["carriers"],
      reductions: [
        { materialId: "mat_future", semanticRole: "future_role" as never, reason: null },
      ],
      uncheckedRequiredSubjectIds: ["ast_ghost"],
      stale: {
        status: "stale",
        reasons: ["material_changed"],
        frozen: false,
        changedMaterialIds: ["mat_first"],
        removedMaterialIds: ["mat_gone"],
        addedMaterialIds: ["mat_new"],
        unverifiableMaterialIds: [],
        frontier: [],
      } as unknown as VisualContinuityItemView["stale"],
      regeneration: [
        {
          kind: "asset",
          id: "ast_lin",
          reason: "material_source",
          materialIds: ["mat_first"],
          reasons: ["material_changed"],
        },
      ] as unknown as VisualContinuityItemView["regeneration"],
      candidates: base.candidates.map((entry, index) => ({
        ...entry,
        state: index === 0 ? "succeeded" : "future_state",
        mode: index === 0 ? "first" : "future_mode",
      })),
    };
  }

  function renderAdvanced() {
    const result = render(
      <VisualContinuityItemCard
        item={advancedView()}
        actions={actions()}
        assetNames={new Map([["ast_lin", "林岚"]])}
      />,
    );
    const advanced = result.container.querySelector("details[data-advanced='true']");
    expect(advanced).not.toBeNull();
    return advanced as HTMLElement;
  }

  it("枚举与 id 都不作为可见文字出现，主体显示资产名，未知资产显示「未命名资产」", () => {
    const advanced = renderAdvanced();
    const text = advanced.textContent ?? "";
    for (const raw of RAW_TOKENS) expect(text).not.toContain(raw);
    expect(text).not.toContain("future_");
    expect(text).toContain("林岚");
    expect(text).toContain(DICTIONARIES.en.visualContinuityUnnamedAsset);
    expect(text).toContain(DICTIONARIES.en.continuityMaterialRole_first_frame);
    expect(text).toContain(DICTIONARIES.en.visualContinuityKind_video_track);
    expect(text).toContain(DICTIONARIES.en.visualContinuityRegenReason_material_source);
    expect(text).toContain(DICTIONARIES.en.visualContinuityOther);
  });

  it("id 只留在 data-* 里，并提供「复制 ID」按钮写入剪贴板", async () => {
    const advanced = renderAdvanced();
    expect(advanced.querySelector("[data-material-id='mat_first']")).not.toBeNull();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const buttons = within(advanced).getAllByRole("button", {
      name: DICTIONARIES.en.visualContinuityCopyId,
    });
    expect(buttons.length).toBeGreaterThan(0);
    const first = advanced.querySelector("[data-material-id='mat_first'] [data-copy-id]");
    expect(first).not.toBeNull();
    fireEvent.click(first as HTMLElement);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("mat_first"));
  });

  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：新增标签 key 齐全且不是原始枚举`, () => {
      const table = DICTIONARIES[locale] as unknown as Record<string, string>;
      const keys = [
        "visualContinuityOther",
        "visualContinuityUnnamedAsset",
        "visualContinuityCopyId",
        "visualContinuityCopied",
        "visualContinuityCandidate",
        "visualContinuityAddedMaterials",
        "visualContinuityRemovedMaterials",
        ...["asset", "derived_asset", "storyboard", "video_track", "image_flow", "candidate"].map(
          (kind) => `visualContinuityKind_${kind}`,
        ),
        ...["material_source", "target"].map((r) => `visualContinuityRegenReason_${r}`),
        ...["succeeded", "failed", "running", "queued"].map(
          (s) => `visualContinuityCandidateState_${s}`,
        ),
      ];
      for (const key of keys) {
        const value = table[key];
        expect(typeof value === "string" && value.trim() !== "", key).toBe(true);
        expect((value ?? "").includes("_"), key).toBe(false);
      }
      if (locale !== "en") {
        for (const key of keys) {
          expect(table[key], key).not.toBe((DICTIONARIES.en as Record<string, string>)[key]);
        }
      }
    });
  }
});

describe("连续性面板标签与机器码三语守卫（T-E02-F10-001）", () => {
  /** 面板的码来自三处：设计码、读模型码、失效原因码；失效原因码只在类型字面量里，按源码文本截取。 */
  function staleReasonCodes(): string[] {
    const source = readFileSync(
      fileURLToPath(new URL("../../../../lib/server/continuityStaleness.ts", import.meta.url)),
      "utf8",
    );
    const body = /export type ContinuityStalenessReasonCode =([^;]+);/.exec(source)?.[1] ?? "";
    return [...body.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] as string);
  }

  const codeKeys = [
    ...new Set([
      ...VISUAL_CONTINUITY_DESIGN_CODES,
      ...VISUAL_CONTINUITY_READ_CODES,
      ...staleReasonCodes(),
    ]),
  ].map((code) => ({ key: `visualContinuityCode_${code}`, token: code }));

  it("能枚举到失效原因码，避免守卫空转", () => {
    expect(staleReasonCodes().length).toBeGreaterThanOrEqual(11);
  });

  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：每个标签 key 与机器码 key 都有白话值（非原始码、无下划线）`, () => {
      const table = DICTIONARIES[locale] as unknown as Record<string, unknown>;
      const entries = [
        ...Object.values(VISUAL_CONTINUITY_LABELS).map((entry) => ({
          key: entry.key,
          token: entry.token,
        })),
        ...codeKeys,
      ];
      const missing = entries.filter(({ key }) => {
        const value = table[key];
        return typeof value !== "string" || !value.trim();
      });
      expect(missing.map((entry) => entry.key)).toEqual([]);
      const raw = entries.filter(({ key, token }) => {
        const value = table[key] as string;
        return value === token || value.includes("_");
      });
      expect(raw.map((entry) => entry.key)).toEqual([]);
    });
  }
});

describe("「高级」区真实形态：Sent as 指纹与 Blocked / History 白话（F-143 / F-144）", () => {
  const FINGERPRINT = "de26add6985e";

  function realView(): VisualContinuityItemView {
    const base = view({});
    return {
      ...base,
      blocked: { code: "reference_capacity_insufficient", detail: "Reference capacity exceeded" },
      blockedHistory: {
        code: "reference_capacity_insufficient",
        detail: "Reference capacity exceeded",
      },
      carriers: [
        {
          materialId: "mat_first",
          semanticRole: "first_frame",
          modality: "image",
          subjectIds: [],
          required: true,
          contentHash: `${FINGERPRINT}ffff`,
          carrier: "reference",
          sent: {
            materialId: "mat_first",
            semanticRole: "first_frame",
            providerRole: "first_frame",
            contentHash: FINGERPRINT,
            order: 0,
          },
          reduced: false,
          reductionReason: null,
          addedSinceFreeze: false,
        },
      ] as unknown as VisualContinuityItemView["carriers"],
    };
  }

  function advanced(locale: "en" | "zh" | "ja") {
    harness.dictionary = DICTIONARIES[locale];
    const { container } = render(
      <VisualContinuityItemCard item={realView()} actions={actions()} />,
    );
    const node = container.querySelector("details[data-advanced='true']");
    expect(node).not.toBeNull();
    return node as HTMLElement;
  }

  it("Sent as 只显示载体名，十六进制指纹进 data-fingerprint", () => {
    const node = advanced("en");
    const text = node.textContent ?? "";
    expect(text).toContain(DICTIONARIES.en.continuityMaterialRole_first_frame);
    expect(text).not.toContain(FINGERPRINT);
    expect(text).not.toMatch(/[0-9a-f]{12}/);
    expect(node.querySelector(`[data-fingerprint='${FINGERPRINT}']`)).not.toBeNull();
  });

  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：候选行可见文字无 12 位十六进制，且含可读的参考图数量`, () => {
      const hex = "cf306b6c89e2";
      const base = realView();
      const item = {
        ...base,
        candidates: [
          {
            ...base.candidates[0],
            sentCarrierCount: 1,
            expectedFingerprint: `${hex}0000aaaa`,
          },
        ],
      } as VisualContinuityItemView;
      harness.dictionary = DICTIONARIES[locale];
      const { container } = render(<VisualContinuityItemCard item={item} actions={actions()} />);
      const row = container.querySelector("li[data-candidate-id]") as HTMLElement;
      expect(row).not.toBeNull();
      const text = row.textContent ?? "";
      expect(text).not.toMatch(/[0-9a-f]{12}/);
      expect(text).toContain(
        DICTIONARIES[locale].visualContinuityCandidateSentCount.replace("{count}", "1"),
      );
      expect(row.querySelector(`[data-fingerprint='${hex}']`)).not.toBeNull();
    });
  }

  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：Blocked / History 显示白话，原码只留 data-code，英文细节收进原文折叠`, () => {
      const node = advanced(locale);
      const text = node.textContent ?? "";
      expect(text).not.toContain("reference_capacity_insufficient");
      expect(text).not.toContain("Reference capacity exceeded");
      const blocked = node.querySelector("[data-blocked-detail='true']");
      const history = node.querySelector("[data-history='true']");
      for (const row of [blocked, history]) {
        expect(row?.querySelector("[data-code='reference_capacity_insufficient']")).not.toBeNull();
        expect(row?.textContent).toContain(
          DICTIONARIES[locale].visualContinuityCode_reference_capacity_insufficient,
        );
      }
      const toggle = within(blocked as HTMLElement).getByRole("button", {
        name: DICTIONARIES[locale].deliveryGateOriginalText,
      });
      fireEvent.click(toggle);
      expect(blocked?.textContent).toContain("Reference capacity exceeded");
    });
  }
});
