import type { PoolConfig } from "pg";
import { parse } from "pg-connection-string";

const UTC_OPTION = "-c timezone=UTC";
// A `-c timezone=…` or `--timezone=…` start-up setting; the server reads the name case-insensitively.
const ZONE_SETTING = /(?:^|\s)(?:-c\s*|--)timezone\s*=\s*(\S+)/gi;
const UTC_ZONE = /^(?:utc|etc\/utc)$/i;
// The URL fields the pool takes, as pg's parser yields them; every other key is dropped,
// so a URL cannot nest another connection string or reach client-only settings.
const URL_FIELDS = [
  "host",
  "port",
  "user",
  "password",
  "database",
  "ssl",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "application_name",
  "options",
] as const;

/**
 * The pool config with the URL replaced by its allowlisted fields, parsed by pg's
 * own parser (the last of a repeated key wins) and laid over the config as pg
 * does, and with UTC as the last start-up option. A non-UTC zone in the options
 * is refused: the adapter rewrites every timestamptz offset to +00:00, so only a
 * UTC session reads and writes the right instants.
 */
export function utcPoolConfig(config: PoolConfig): PoolConfig {
  const { connectionString, ...rest } = config;
  const parsed: Record<string, unknown> = connectionString
    ? parse(connectionString)
    : {};
  const fromUrl = Object.fromEntries(
    URL_FIELDS.filter((key) => key in parsed).map((key) => [key, parsed[key]]),
  );
  // pg ends each start-up field at a NUL, so one inside a value would add a field of its own.
  const withNul = Object.entries(fromUrl).find(
    ([, value]) => typeof value === "string" && value.includes("\0"),
  )?.[0];
  if (withNul !== undefined) {
    throw new Error(
      `DATABASE_URL's ${withNul} contains a NUL byte, which would add a start-up setting of its own. Remove it from the URL.`,
    );
  }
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
