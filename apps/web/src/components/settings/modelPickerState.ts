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
}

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
 * 当前值属于这个 provider、却不在候选里时，把它插到最前面：用户看到的选择不能被一次拉取失败
 * 悄悄抹掉。`selectedProvider` 为 null 时返回空数组。
 */
export function buildModelOptions({
  kind,
  selectedProvider,
  remoteModels,
  comfyFiles,
  value,
}: {
  kind: string;
  selectedProvider: PickerProvider | null;
  remoteModels: PickerModel[] | undefined;
  comfyFiles: PickerComfyFile[];
  value: PickerValue | null;
}): { label: string; value: string }[] {
  if (!selectedProvider) return [];

  const options =
    selectedProvider.id === "comfyui"
      ? comfyFiles
          .filter((file) => file.kind === kind)
          .map((file) => ({ label: file.name, value: `comfyui-${kind}:${file.id}` }))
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
