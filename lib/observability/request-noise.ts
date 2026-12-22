/**
 * Failures of a visitor's or bot's own request. Only what the SDK caught by itself is
 * noise: an error our code captured, tagged or not, always reports.
 */

// What `request.formData()` throws for a POST that carries no form.
const FORMLESS_POST =
  'Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".';

// The SDK's own catches: the browser's global handlers, and Next's request-error hook.
const BROWSER_GLOBAL_HANDLERS: ReadonlySet<string> = new Set([
  "auto.browser.global_handlers.onerror",
  "auto.browser.global_handlers.onunhandledrejection",
]);
const REQUEST_ERROR_HOOK = "auto.function.nextjs.on_request_error";

type ThrownValue = {
  type?: string;
  value?: string;
  mechanism?: { type?: string; handled?: boolean };
};

type RequestEvent = { exception?: { values?: ThrownValue[] } };

/** A browser's request to this site that never got an answer; another host may be a blocked vendor. */
function isOwnNetworkDrop(value: string, pageHost: string | undefined) {
  if (!pageHost) return false;
  return (
    value === "Failed to fetch" || value === `Failed to fetch (${pageHost})`
  );
}

function isNoise(
  { type, value = "", mechanism }: ThrownValue,
  pageHost: string | undefined,
) {
  if (type !== "TypeError" || mechanism?.handled !== false) return false;
  if (value === FORMLESS_POST) return mechanism.type === REQUEST_ERROR_HOOK;
  return (
    BROWSER_GLOBAL_HANDLERS.has(mechanism.type ?? "") &&
    isOwnNetworkDrop(value, pageHost)
  );
}

export function isUnreportedRequestNoise(
  event: RequestEvent,
  pageHost: string | undefined = typeof window === "undefined"
    ? undefined
    : window.location.host,
): boolean {
  const values = event.exception?.values ?? [];
  return values.length > 0 && values.every((v) => isNoise(v, pageHost));
}
