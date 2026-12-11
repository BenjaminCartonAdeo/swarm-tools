/**
 * Plugin configuration defaults and resolution.
 */

export interface SwarmPluginConfig {
  autoRecall: boolean;
  autoCapture: boolean;
  maxRecallResults: number;
  minScore: number;
  dedupScore: number;
  memoryScope: string;
  globalMemoryPath: string;
  decayTierFilter: string;
  extractEntitiesOnCapture: boolean;
  recallCooldownMs: number;
  maxCapturePerTurn: number;
  captureContentLimit: number;
  recallContentLimit: number;
  debug: boolean;
}

export const DEFAULT_CONFIG: SwarmPluginConfig = {
  autoRecall: true,
  autoCapture: true,
  maxRecallResults: 3,
  minScore: 0.55,
  dedupScore: 0.85,
  memoryScope: "global",
  globalMemoryPath: `${process.env.HOME}/clawd`,
  decayTierFilter: "hot",
  extractEntitiesOnCapture: true,
  recallCooldownMs: 30000,
  maxCapturePerTurn: 1,
  captureContentLimit: 1000,
  recallContentLimit: 600,
  debug: false,
};

export function resolveConfig(pluginConfig: unknown): SwarmPluginConfig {
  return { ...DEFAULT_CONFIG, ...((pluginConfig ?? {}) as Partial<SwarmPluginConfig>) };
}
