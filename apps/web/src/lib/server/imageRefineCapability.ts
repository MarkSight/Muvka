import { type MuvkaDb, comfyApiFiles } from "@muvka/db";
/**
 * 图像精修能力解析（D-704）：按目标图片模型判定三种精修模式是否可用，fail-closed，不猜测能力。
 *
 * 走与派发相同的解析链 `resolveJobProvider`，只读、不发请求。解析抛错、解析到的不是所请求的
 * 图片模型、钉住的工作流缺失或损坏，一律全部不可用（`model_unresolved`）；入口只渲染 `available` 的模式，
 * 受理路由对所选模式再算一次，不可用即 409。
 */
import {
  analyzeComfyWorkflow,
  inputContractFromComfy,
  inputContractFromModel,
} from "@muvka/providers";
import type { InputContract } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { resolveJobProvider } from "./workers";

export type RefineMode = "inpaint" | "mark_edit" | "view_relight";

export type RefineUnavailableReason =
  | "model_not_configured"
  | "model_unresolved"
  /** 契约里没有 edit_source + edit_mask 必填槽位。 */
  | "mask_edit_unverified"
  /** identity_ref 上限为 0。 */
  | "reference_slot_missing";

export interface RefineCapabilities {
  modelRef: string | null;
  /** identity_ref 槽位上限；未解析时为 0。 */
  referenceLimit: number;
  modes: Record<RefineMode, { available: boolean; reason: RefineUnavailableReason | null }>;
}

/** 与 `workers.ts` 的模型引用解析同形态：可带 `provider::` 前缀，ComfyUI 模型可带 `:<工作流 id>` 后缀。 */
function requestedModelName(modelRef: string): string {
  const rest = modelRef.includes("::") ? modelRef.slice(modelRef.indexOf("::") + 2) : modelRef;
  return /^(comfyui-[a-z0-9-]+):.+$/.exec(rest)?.[1] ?? rest;
}

function allUnavailable(
  modelRef: string | null,
  reason: RefineUnavailableReason,
): RefineCapabilities {
  return {
    modelRef,
    referenceLimit: 0,
    modes: {
      inpaint: { available: false, reason },
      mark_edit: { available: false, reason },
      view_relight: { available: false, reason },
    },
  };
}

function hasEditSlots(contract: InputContract): boolean {
  const required = (role: string) =>
    contract.slots.some((slot) => slot.role === role && slot.required === true);
  return required("edit_source") && required("edit_mask");
}

function referenceLimitOf(contract: InputContract): number {
  return contract.slots.find((slot) => slot.role === "identity_ref")?.max ?? 0;
}

export function resolveImageRefineCapabilities(
  db: MuvkaDb,
  projectId: string,
  modelRef: string | null,
): RefineCapabilities {
  if (!modelRef) return allUnavailable(null, "model_not_configured");
  try {
    const resolved = resolveJobProvider(db, projectId, "image", modelRef);
    const model = resolved.def.models.find(
      (candidate) => candidate.kind === "image" && candidate.modelName === resolved.modelName,
    );
    if (!model || model.kind !== "image") return allUnavailable(modelRef, "model_unresolved");
    // 请求的模型与实际落到的模型不一致（连接失效后落到别的模型）时不替用户换模型。
    if (requestedModelName(modelRef) !== resolved.modelName) {
      return allUnavailable(modelRef, "model_unresolved");
    }

    const modelContract = inputContractFromModel(model);
    let editContract: InputContract | null = modelContract;
    let referenceContract = modelContract;
    if (resolved.def.transport === "comfyui") {
      // 本地节点图：编辑能力只认钉住的具体工作流；未钉住时选不出蒙版工作流，inpaint 不可用。
      if (resolved.workflowFileId === undefined) {
        editContract = null;
      } else {
        const file = db
          .select({ json: comfyApiFiles.json })
          .from(comfyApiFiles)
          .where(eq(comfyApiFiles.id, resolved.workflowFileId))
          .get();
        if (!file) return allUnavailable(modelRef, "model_unresolved");
        const workflow = inputContractFromComfy(analyzeComfyWorkflow(JSON.parse(file.json)));
        editContract = workflow;
        referenceContract = workflow;
      }
    }

    const referenceLimit = referenceLimitOf(referenceContract);
    const referenceMode = {
      available: referenceLimit >= 1,
      reason: referenceLimit >= 1 ? null : ("reference_slot_missing" as const),
    };
    const editable = editContract !== null && hasEditSlots(editContract);
    const capabilities: RefineCapabilities = {
      modelRef,
      referenceLimit,
      modes: {
        inpaint: editable
          ? { available: true, reason: null }
          : { available: false, reason: "mask_edit_unverified" },
        mark_edit: referenceMode,
        view_relight: { ...referenceMode },
      },
    };
    return capabilities;
  } catch {
    return allUnavailable(modelRef, "model_unresolved");
  }
}

/** 受理路由用：所选模式不可用时返回原因，可用返回 null。 */
export function refineModeUnavailableReason(
  capabilities: RefineCapabilities,
  mode: RefineMode,
): RefineUnavailableReason | null {
  const entry = capabilities.modes[mode];
  return entry.available ? null : (entry.reason ?? "model_unresolved");
}
