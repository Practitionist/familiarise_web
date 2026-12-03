const UTC_OPTION = "-c timezone=UTC";
// A `-c timezone=…` or `--timezone=…` start-up setting; the server reads the name case-insensitively.
const ZONE_SETTING = /(?:^|\s)(?:-c\s*|--)timezone\s*=\s*(\S+)/gi;
const UTC_ZONE = /^(?:utc|etc\/utc)$/i;

/** What a pool is opened with so that every session it starts is UTC. */
export interface UtcSession {
  connectionString: string | undefined;
  options: string;
}

function asUrl(connectionString: string | undefined): URL | null {
  if (!connectionString || !/^postgres(?:ql)?:\/\//i.test(connectionString)) {
    return null;
  }
  try {
    return new URL(connectionString);
  } catch {
    return null;
  }
}

/**
 * The driver lets a URL's own `options` replace the configured one, so a URL
 * that carries any gets UTC written into them. A URL that names another zone is
 * refused: the adapter drops every timestamp's offset, so a non-UTC session
 * reads and writes the wrong instants.
 */
export function utcSession(connectionString: string | undefined): UtcSession {
  const url = asUrl(connectionString);
  const own = url?.searchParams.get("options")?.trim();
  if (!url || !own) return { connectionString, options: UTC_OPTION };

  const zones = [...own.matchAll(ZONE_SETTING)].map((match) =>
    match[1].replace(/['"\\]/g, ""),
  );
  const other = zones.find((zone) => !UTC_ZONE.test(zone));
  if (other !== undefined) {
    throw new Error(
      `DATABASE_URL asks for the session time zone "${other}" in its options. Every database session must be UTC: remove that setting from the URL.`,
    );
  }
  const options = zones.length > 0 ? own : `${own} ${UTC_OPTION}`;
  url.searchParams.set("options", options);
  return { connectionString: url.toString(), options };
}
