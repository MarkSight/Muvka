export type TelemetryMode = "off" | "local" | "otlp";

export interface TelemetryConfig {
  mode: TelemetryMode;
  recordInputs: false;
  recordOutputs: false;
}

export function telemetryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const rawMode = (env.MARKARTLAND_TELEMETRY ?? "local").toLowerCase();
  const mode: TelemetryMode =
    rawMode === "off" || rawMode === "local" || rawMode === "otlp" ? rawMode : "local";
  return {
    mode,
    // Keep these names reserved for future server observability, but do not
    // allow prompt/output capture in the local owner.
    recordInputs: false,
    recordOutputs: false,
  };
}
