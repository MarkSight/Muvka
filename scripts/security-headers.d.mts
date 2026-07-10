export interface SecurityHeaderEntry {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

export function securityHeadersConfig(): SecurityHeaderEntry[];
