/**
 * Server-derived human label for an auth session ("Chrome on Windows").
 *
 * Derived at read time from `Session.userAgent`; nothing is persisted.
 *
 * Deliberately dependency-free (~40 lines of regex, no ua-parser-js):
 * the label is coarse by design — browser family + OS family only. The
 * raw `userAgent` string never leaves the server; the device list API
 * returns this label, so no fingerprint lands in devtools or logs.
 *
 * Pure and deterministic — unit-tested in
 * `__tests__/auth/derive-device-label.test.ts`.
 */
export function deriveDeviceLabel(
  userAgent: string | null | undefined,
): string {
  if (!userAgent || typeof userAgent !== "string" || !userAgent.trim()) {
    return "Unknown device";
  }
  const ua = userAgent;
  const app = detectApp(ua);
  if (app) return app;

  const os = detectOs(ua);
  const browser = detectBrowser(ua);
  if (browser === "Unknown browser" && os === "Unknown OS") {
    return "Unknown device";
  }
  if (browser === "Unknown browser") return os;
  if (os === "Unknown OS") return browser;
  return `${browser} on ${os}`;
}

/**
 * The app sends `Familiarise/1.0.0 (Android 14; Google Pixel 8)`, so it can be
 * named with its phone, or with the system when the phone is not known.
 */
function detectApp(ua: string): string | null {
  const parts = /^Familiarise\/\S+ \(([^;()]*)(?:; ([^;()]*))?\)$/.exec(ua);
  if (!parts) return null;
  const phone = parts[2]?.trim().slice(0, 60);
  if (phone) return `Familiarise app on ${phone}`;
  const system = /^(Android|iOS)\b/.exec(parts[1])?.[1];
  return system ? `Familiarise app on ${system}` : "Familiarise app";
}

function detectOs(ua: string): string {
  // Order matters: iOS/Android tokens also contain "Mac OS X" / "Linux".
  if (/iPhone|iPad|iPod/i.test(ua)) {
    if (/iPad/i.test(ua)) return "iPad";
    return "iPhone";
  }
  if (/Android/i.test(ua)) return "Android";
  if (/Windows NT/i.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macOS";
  // CrOS before Linux: ChromeOS UAs can carry both tokens.
  if (/CrOS/i.test(ua)) return "ChromeOS";
  if (/Linux/i.test(ua)) return "Linux";
  return "Unknown OS";
}

function detectBrowser(ua: string): string {
  // Order matters: Edge/Opera/Brave all embed "Chrome"; check them first.
  // "Edg/" is Chromium Edge, "Edge/" is legacy EdgeHTML.
  if (/Edg\/|Edge\//i.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  // Firefox on iOS reports "FxiOS", not "Firefox".
  if (/Firefox\/|FxiOS\//i.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\//i.test(ua)) return "Chrome";
  // Safari last: Chrome-on-iOS also contains "Safari".
  if (/Safari\//i.test(ua)) return "Safari";
  return "Unknown browser";
}
