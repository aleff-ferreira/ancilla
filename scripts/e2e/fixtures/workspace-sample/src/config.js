export const DEFAULT_CONFIG = {
  maxRetries: 3,
  timeoutMs: 5000,
  compactionThreshold: 0.72,
  targetRatio: 0.5,
  featureTag: "E2E_CONFIG_MARKER",
};

export function mergeConfig(overrides = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
  };
}
