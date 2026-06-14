export interface ProviderInput {
  key: string;
}

export function providerInputAttributes(providerId: string, input: ProviderInput) {
  return {
    name: `${providerId}-${input.key}`,
    autoComplete: input.key === "apiKey" ? "new-password" : "off",
    autoCorrect: "off" as const,
    spellCheck: false,
  };
}
