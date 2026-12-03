import type { PoolConfig } from "pg";
import { parse } from "pg-connection-string";

const UTC_OPTION = "-c timezone=UTC";
// A `-c timezone=…` or `--timezone=…` start-up setting; the server reads the name case-insensitively.
const ZONE_SETTING = /(?:^|\s)(?:-c\s*|--)timezone\s*=\s*(\S+)/gi;
const UTC_ZONE = /^(?:utc|etc\/utc)$/i;
// pg-pool reads these from its own config and never from the URL, so a URL cannot set them.
const POOL_KEYS = new Set([
  "max",
  "poolSize",
  "min",
  "idleTimeoutMillis",
  "connectionTimeoutMillis",
  "maxUses",
  "maxLifetimeSeconds",
  "allowExitOnIdle",
  "log",
  "Client",
  "Promise",
  "verify",
  "onConnect",
]);

/**
 * The settings pg would connect with for this config, with UTC as the last
 * start-up option. The URL goes through pg's own parser (the last of a repeated
 * key wins) and over the config the way pg merges it, so the options checked
 * are the ones the driver would send. A non-UTC zone in them is refused: the
 * adapter drops every timestamp's offset, so that session would shift every instant.
 */
export function utcPoolConfig(config: PoolConfig): PoolConfig {
  const { connectionString, ...rest } = config;
  const fromUrl = Object.fromEntries(
    Object.entries(connectionString ? parse(connectionString) : {}).filter(
      ([key]) => !POOL_KEYS.has(key),
    ),
  );
  const resolved = Object.assign({}, rest, fromUrl);
  const own =
    typeof resolved.options === "string" ? resolved.options.trim() : "";

  const other = [...own.matchAll(ZONE_SETTING)]
    .map((match) => match[1].replace(/['"\\]/g, ""))
    .find((zone) => !UTC_ZONE.test(zone));
  if (other !== undefined) {
    throw new Error(
      `DATABASE_URL asks for the session time zone "${other}" in its options. Every database session must be UTC: remove that setting from the URL.`,
    );
  }
  return Object.assign(resolved, {
    options: own ? `${own} ${UTC_OPTION}` : UTC_OPTION,
  });
}
