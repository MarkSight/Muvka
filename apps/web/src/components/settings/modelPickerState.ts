export interface PickerProvider {
  id: string;
  name: string;
  models: { kind: string; name: string; modelName: string }[];
}

export interface PickerModel {
  kind: string;
  name: string;
  modelName: string;
}

export interface PickerComfyFile {
  id: string;
  name: string;
  kind: string;
}

export interface PickerValue {
  providerId: string;
  modelName: string;
}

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
  const matchedByModel = providers.find((provider) =>
    provider.models.some((model) => model.kind === kind && model.modelName === value?.modelName),
  );
  return matchedByModel?.id ?? providers[0]?.id ?? "";
}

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
