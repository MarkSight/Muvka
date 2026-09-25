import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * T-E06-F03-036 acceptance: the production page must show, per asset /
 * storyboard / video track, which references were actually sent, which subjects
 * each carrier covers, which optional items were reduced, the visual gate state
 * (including warn/unavailable/legacy), the hash-based stale reasons with their
 * minimal regeneration entry, and the preserve-vs-replace regeneration
 * distinction. Nothing here computes a hash, similarity or capacity: the panel
 * renders owner facts and the stable codes those owners produced.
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
  type VisualContinuityCandidateFact,
  type VisualContinuityItemFacts,
  type VisualContinuityItemView,
  projectVisualContinuityItem,
} from "@/lib/server/visualContinuityView";

/* ── fixtures (owner-shaped facts; no hashes are computed here) ──────────── */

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
 * The shared ConfirmDialog renders a backdrop button carrying the cancel label
 * as well; destructive confirmation clicks the real panel button (the last one).
 */
function confirmDialogCancel(): HTMLElement {
  const matches = screen.getAllByRole("button", { name: DICTIONARIES.en.cancel });
  return matches[matches.length - 1] as HTMLElement;
}

function confirmDialogAccept(): HTMLElement {
  return screen.getByRole("button", { name: DICTIONARIES.en.confirmAction });
}

/**
 * The panel resolves an optional dictionary key and falls back to a stable
 * machine token; assertions use the same resolution so the suite stays true
 * whether or not the i18n owner (T037) has landed the translated keys yet.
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

  /* ── read-model projection: gate / stale / carriers / reductions ──────── */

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
    // The prop was required-free and absent from the frozen request: a recorded reduction.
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

  /* ── rendering: six gate states, reductions, stale, candidates ─────────── */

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
      // §2.4 / D-006: the status colour is now the registered success token, so
      // "green" means the success triple — no raw emerald palette class remains.
      expect(chip?.className.includes("status-success")).toBe(status === "pass");
      expect(chip?.getAttribute("aria-label")).toContain(label("gateHeading"));
    },
  );

  it("渲染 required/optional 主体、实发载体身份与 optional reduction 原因", () => {
    render(<VisualContinuityItemCard item={view()} actions={actions()} />);
    const list = screen.getByRole("article");
    expect(within(list).getAllByText(label("required")).length).toBe(2);
    expect(within(list).getAllByText(label("optional")).length).toBe(1);
    expect(list.textContent).toContain("reference_image_1");
    expect(list.textContent).toContain("reference_image_2");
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
    expect(changed?.textContent).toContain("mat_lin");
    const frontier = card.querySelector("[data-regeneration='true']");
    expect(frontier?.textContent).toContain("asset:asset-lin");
    expect(frontier?.textContent).toContain("mat_lin");
  });

  it("失败 candidate 保持可见、显示 mismatch code 且不可选", () => {
    render(<VisualContinuityItemCard item={view()} actions={actions()} />);
    const card = screen.getByRole("article");
    const row = card.querySelector("[data-candidate-id='candidate-failed']");
    expect(row).not.toBeNull();
    expect(row?.getAttribute("data-selection")).toBe("blocked");
    expect(row?.textContent).toContain(code("candidate_visual_mismatch"));
    const select = within(row as HTMLElement).getByRole("button");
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
    expect(alert.textContent).toContain(code("reference_capacity_insufficient"));
    expect(alert.textContent).toContain("does not fit reference mode");
  });

  /* ── actions: preserve default, replace dangerous + second confirm ─────── */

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
    // §5.2: destructive actions now use the registered `.btn-danger` variant
    // (it replaced the raw `bg-red-600` literal), so "danger-coloured" means the
    // danger variant rather than an `red` palette class.
    expect(preserve.className).not.toContain("btn-danger");
    expect(replace.className).toContain("btn-danger");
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
    // §5.2: the destructive confirm uses the registered `.btn-danger` variant
    // (it replaced the raw `bg-red-600` literal in T-E03-F02-009).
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
    const select = screen.getByLabelText(`${label("selectCandidate")} candidate-selected`);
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

  /* ── container: query wiring + real request payloads + conflicts ───────── */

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
    // The failed expected value is surfaced, not silently replaced and retried.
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

  /* ── keyboard / a11y / narrow screen ──────────────────────────────────── */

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
      // A blocked candidate is intentionally unfocusable.
      if (button.hasAttribute("disabled")) continue;
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    // Dense evidence lives in native disclosure widgets, which are keyboard operable.
    const summaries = card.querySelectorAll("summary");
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(card.querySelectorAll("[role='button']").length).toBe(0);
    expect(card.querySelectorAll("[tabindex='-1']").length).toBe(0);

    const selectedRow = card.querySelector(
      "[data-candidate-id='candidate-selected']",
    ) as HTMLElement;
    const select = within(selectedRow).getByRole("button");
    expect(select.getAttribute("aria-label")).toContain("candidate-selected");
  });

  it("移动窄屏：单列网格、可换行芯片、长 id 断行且无固定宽度", () => {
    render(<VisualContinuityPanel projectId="project-a" kind="asset" targetIds={["asset-a"]} />);
    const section = screen.getByRole("region", { name: DICTIONARIES.en.continuityPanelAria });
    const grid = section.querySelector("div.grid");
    expect(grid?.className).toContain("grid-cols-1");
    expect(grid?.className).toContain("lg:grid-cols-2");
    const card = screen.getByRole("article");
    expect(card.className).toContain("min-w-0");
    expect(card.className).not.toMatch(/w-\[/);
    expect(card.querySelector("ul.flex-wrap")).not.toBeNull();
    expect(card.querySelectorAll("[class*='break-all']").length).toBeGreaterThan(0);
    expect(section.querySelector("[class*='flex-wrap']")).not.toBeNull();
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
