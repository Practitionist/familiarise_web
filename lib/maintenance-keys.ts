// Shared maintenance Redis keys (edge-safe).
export const REDIS_KEYS = {
  PHASE: "maintenance:phase",
  CONFIG: "maintenance:config",
  REVISION: "maintenance:revision",
} as const;

// One cache period bounds how long any instance enforces a phase the window no longer has.
export const MAINTENANCE_CACHE_MS = 15_000;
