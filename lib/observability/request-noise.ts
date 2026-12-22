/**
 * Failures of a visitor's or bot's own request. Each is noise only while no code of
 * ours reported it, which is what the `subsystem` tag records.
 */

// What `request.formData()` throws for a POST that carries no form.
const FORMLESS_POST =
  'Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".';

type RequestEvent = {
  tags?: Record<string, unknown>;
  exception?: { values?: { type?: string; value?: string }[] };
};

/** A browser's request to this site that never got an answer; another host may be a blocked vendor. */
function isOwnNetworkDrop(value: string, pageHost: string | undefined) {
  if (!pageHost) return false;
  return (
    value === "Failed to fetch" || value === `Failed to fetch (${pageHost})`
  );
}

export function isUnreportedRequestNoise(
  event: RequestEvent,
  pageHost: string | undefined = typeof window === "undefined"
    ? undefined
    : window.location.host,
): boolean {
  if (event.tags?.subsystem) return false;
  const values = event.exception?.values ?? [];
  return (
    values.length > 0 &&
    values.every(
      ({ type, value = "" }) =>
        type === "TypeError" &&
        (value === FORMLESS_POST || isOwnNetworkDrop(value, pageHost)),
    )
  );
}
