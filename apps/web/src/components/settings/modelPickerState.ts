/**
 * 两级模型选择器（`ModelPicker`）的纯状态与编解码：已保存的模型引用怎么读进选择器、选择器怎么
 * 写回存储值、切 provider 时默认选哪个模型、第二级要列哪些候选。
 *
 * 数据通道：`/api/providers`、`/api/providers/:id/models`、`/api/me/catalog`、`/api/comfy-files`
 * → `ModelPicker` 组件 → 这些函数 → 组件回传的 `{ providerId, modelName }` → 表单保存的引用字符串。
 * 边界：不发请求、不缓存，也不决定服务端怎么解析一个引用；这里只算选择器自己的状态。
 * 不变量：
 *   1. 存储形态是 `providerId::modelName`，分隔符与 `lib/server/modelRef.ts` 同一口径，改一处要
 *      同步另一处；只存模型名的遗留值读进来时 `providerId` 为空串，由服务端的解析链兜底；
 *   2. `providerId` 只是一个引用，不代表解析优先级——服务端模型解析只有一条链，没有项目级层
 *      （全局默认绑定 → 首个启用 provider），见
 *      docs/fixlog/20260622-模型解析折叠为单一全局默认.md）。
 */

/** 选择器第一级的一项：一个启用中、且声明了当前类别的 provider。 */
export interface PickerProvider {
  id: string;
  name: string;
  /** 该 provider 声明或远端返回的模型；`kind` 决定它属于哪一级类别。 */
  models: { kind: string; name: string; modelName: string }[];
}

/** 一个可选项，`modelName` 是保存到引用里的值。 */
export interface PickerModel {
  kind: string;
  name: string;
  modelName: string;
}

/** ComfyUI 已注册的工作流文件；`value` 会被编成 `comfyui-<kind>:<fileId>`。 */
export interface PickerComfyFile {
  id: string;
  name: string;
  kind: string;
  /**
   * 生成模型族标注（`/api/comfy-files` 行级字段；服务端 owner：`lib/server/comfyWorkflowFamilies.ts`，
   * 协议字符串两侧同名）。studio 图片五档归 `qwen-image-studio`，已退役 Config A 文生图归
   * `legacy-configa-image`，个人自定义工作流为 null / 缺省。
   */
  generationFamily?: string | null;
}

/**
 * ComfyUI 图片工作流的「模型族」折叠常量（2026-10-09 族选档，与
 * docs/designs/2026-10-09-资产清单图片模型选择.md D-004 同源）。族标注字符串与
 * `lib/server/comfyWorkflowFamilies.ts` 同口径，族 ref 裸名与 `storyboardImageModelRouting.ts`
 * 的 `STUDIO_IMAGE_FAMILY_MODEL` 同口径——跨 API 边界的协议值，两侧各自声明、测试对账。
 */
export const COMFY_IMAGE_FAMILY_STUDIO = "qwen-image-studio";
export const COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A = "legacy-configa-image";
export const COMFY_STUDIO_IMAGE_FAMILY_MODEL = "comfyui-studio-image";

/** 选择器的值；`providerId` 为空串表示只有模型名可用（遗留值或未指定来源）。 */
export interface PickerValue {
  providerId: string;
  modelName: string;
}

/** 模型引用的分隔符，与 `lib/server/modelRef.ts` 的 `MODEL_REF_SEPARATOR` 必须一致。 */
const MODEL_REF_SEPARATOR = "::";

/**
 * 选择器的值编码成存储字符串。没有模型名返回 null（调用方按「清空」处理）；没有 providerId 时
 * 只写模型名，与遗留数据的形态一致。
 */
export function pickerValueToStoredTextModel(value: PickerValue | null): string | null {
  if (!value?.modelName) return null;
  if (!value.providerId) return value.modelName;
  return `${value.providerId}${MODEL_REF_SEPARATOR}${value.modelName}`;
}

/**
 * 存储字符串还原成选择器的值。没有分隔符时整串当模型名、`providerId` 给空串（遗留值）。
 * 空值返回 null。
 */
export function storedTextModelToPickerValue(value: string | null | undefined): PickerValue | null {
  if (!value) return null;
  const index = value.indexOf(MODEL_REF_SEPARATOR);
  if (index === -1) return { providerId: "", modelName: value };
  return {
    providerId: value.slice(0, index),
    modelName: value.slice(index + MODEL_REF_SEPARATOR.length),
  };
}

/** `/api/me/catalog` 返回的一行模型（只挑选择器要用的字段）。 */
export interface PickerCatalogRow {
  providerId: string;
  providerName: string;
  kind: string;
  name: string;
  modelName: string;
}

/**
 * 把 `/api/me/catalog` 的扁平模型行按 provider 分组成第一级列表。
 *
 * 目录本身就是「当前用户生效的启用连接 × 各自可选模型」（个人行压系统行，发现失败回退静态声明
 * 都在服务端算好），所以分组结果可以直接当第一级用，不需要再看配置行的 enabled。分组保持目录
 * 返回顺序（服务端按启用配置顺序产出），不在客户端重排。
 */
export function catalogRowsToProviders(rows: readonly PickerCatalogRow[]): PickerProvider[] {
  const byProvider = new Map<string, PickerProvider>();
  for (const row of rows) {
    let provider = byProvider.get(row.providerId);
    if (!provider) {
      provider = { id: row.providerId, name: row.providerName, models: [] };
      byProvider.set(row.providerId, provider);
    }
    provider.models.push({ kind: row.kind, name: row.name, modelName: row.modelName });
  }
  return [...byProvider.values()];
}

/**
 * 第一级当前选中的 provider id，按优先级取第一个命中：草稿选择（用户刚在下拉里点的）→ 值里的
 * providerId（即使它已不可选也保留，否则界面会自己跳到别的 provider）→ 用模型名反查 provider →
 * 第一个可用 provider → 空串。
 */
export function resolveSelectedProviderId({
  providers,
  kind,
  value,
  draftProviderId,
}: {
  providers: PickerProvider[];
  kind: string;
  value: PickerValue | null;
  draftProviderId: string | null;
}): string {
  if (draftProviderId && providers.some((provider) => provider.id === draftProviderId)) {
    return draftProviderId;
  }
  if (value?.providerId && providers.some((provider) => provider.id === value.providerId)) {
    return value.providerId;
  }
  if (value?.providerId) return value.providerId;
  const matchedByModel = providers.find((provider) =>
    provider.models.some((model) => model.kind === kind && model.modelName === value?.modelName),
  );
  return matchedByModel?.id ?? providers[0]?.id ?? "";
}

/**
 * 第二级的候选项。ComfyUI 用已注册的工作流文件（value 编成 `comfyui-<kind>:<fileId>`），其他
 * provider 优先用远端拉到的模型列表，没有才退回定义里声明的模型。
 *
 * `comfyImageFamily` 为 true 时（资产清单工具条，2026-10-09 族选档）：image 类别下 studio 图片
 * 工作流折叠为一个「模型族」选项（value = 裸族名，label 先占位裸名，由 `modelDisplayName` 按
 * 字典翻成展示名），已退役族的工作流不进候选；未标注族的个人工作流仍逐个列出。该形态只在
 * 显式传入时启用——族 ref 的服务端消费路径尚未在画布 / 设置页审计，不全局放开。
 *
 * 当前值属于这个 provider、却不在候选里时，把它插到最前面：用户看到的选择不能被一次拉取失败
 * 悄悄抹掉。`selectedProvider` 为 null 时返回空数组。
 */
export function buildModelOptions({
  kind,
  selectedProvider,
  remoteModels,
  comfyFiles,
  value,
  comfyImageFamily = false,
}: {
  kind: string;
  selectedProvider: PickerProvider | null;
  remoteModels: PickerModel[] | undefined;
  comfyFiles: PickerComfyFile[];
  value: PickerValue | null;
  comfyImageFamily?: boolean;
}): { label: string; value: string }[] {
  if (!selectedProvider) return [];

  const options =
    selectedProvider.id === "comfyui"
      ? comfyImageFamily && kind === "image"
        ? comfyImageFamilyOptions(comfyFiles.filter((file) => file.kind === kind))
        : uniqueComfyOptions(
            comfyFiles.filter((file) => file.kind === kind),
            kind,
            value,
          )
      : (remoteModels ?? selectedProvider.models)
          .filter((model) => model.kind === kind)
          .map((model) => ({ label: model.name, value: model.modelName }));

  if (
    value?.providerId === selectedProvider.id &&
    value.modelName &&
    !options.some((option) => option.value === value.modelName)
  ) {
    return [{ label: value.modelName, value: value.modelName }, ...options];
  }

  return options;
}

/** 同名注册只占一个候选；已有选择优先，避免去重把用户钉住的工作流换成另一份。 */
function uniqueComfyOptions(files: PickerComfyFile[], kind: string, value: PickerValue | null) {
  const byName = new Map<string, { label: string; value: string }>();
  for (const file of files) {
    const option = { label: file.name, value: `comfyui-${kind}:${file.id}` };
    if (
      !byName.has(file.name) ||
      (value?.providerId === "comfyui" && value.modelName === option.value)
    ) {
      byName.set(file.name, option);
    }
  }
  return [...byName.values()];
}

/**
 * 族折叠的候选列表：已注册且标注 studio 族的图片工作流归为一个族选项，已退役族隐藏，
 * 其余照旧。族文件存在才给族选项——没有任何 ready 的 studio 行时族 ref 落不了档，不虚设入口。
 */
function comfyImageFamilyOptions(files: PickerComfyFile[]): { label: string; value: string }[] {
  const hasStudioFamily = files.some((file) => file.generationFamily === COMFY_IMAGE_FAMILY_STUDIO);
  const options: { label: string; value: string }[] = [];
  if (hasStudioFamily) {
    options.push({
      label: COMFY_STUDIO_IMAGE_FAMILY_MODEL,
      value: COMFY_STUDIO_IMAGE_FAMILY_MODEL,
    });
  }
  for (const file of files) {
    if (file.generationFamily === COMFY_IMAGE_FAMILY_STUDIO) continue;
    if (file.generationFamily === COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A) continue;
    options.push({ label: file.name, value: `comfyui-image:${file.id}` });
  }
  return options;
}

/**
 * 族折叠开启时把已存的具体档位 ref 归一到族选中态：指向 studio 族工作流的旧 ref
 * （`comfyui-image:<fileId>` 旧工具条形态，或 `comfyui-studio-image-<tier>:<fileId>` 注册表钉住
 * 形态）映射为族 ref；指向已退役族或其他工作流的 ref 原样返回，作为 stale 值诚实可见。
 * 族标注来自 `/api/comfy-files` 行（清单未就绪时不映射，保持原值）。
 */
export function comfyFamilyPickerValue(
  value: PickerValue | null,
  comfyFiles: PickerComfyFile[],
): PickerValue | null {
  if (!value || value.providerId !== "comfyui") return value;
  if (value.modelName === COMFY_STUDIO_IMAGE_FAMILY_MODEL) return value;
  const match = /^comfyui-(?:image|studio-image-[a-z0-9-]+):(.+)$/.exec(value.modelName);
  if (!match) return value;
  const file = comfyFiles.find((candidate) => candidate.id === match[1]);
  return file?.generationFamily === COMFY_IMAGE_FAMILY_STUDIO
    ? { providerId: value.providerId, modelName: COMFY_STUDIO_IMAGE_FAMILY_MODEL }
    : value;
}

/**
 * 切换 provider 后建议的值：取新 provider 在该类别下的第一个模型。新 provider 没有这个类别的
 * 模型时返回 null，调用方保持原值不动，而不是写一个空选择。
 */
export function modelSelectionForProviderChange({
  providerId,
  providers,
  kind,
}: {
  providerId: string;
  providers: PickerProvider[];
  kind: string;
}): PickerValue | null {
  const provider = providers.find((candidate) => candidate.id === providerId);
  const model = provider?.models.find((candidate) => candidate.kind === kind);
  if (!provider || !model) return null;
  return { providerId: provider.id, modelName: model.modelName };
}
