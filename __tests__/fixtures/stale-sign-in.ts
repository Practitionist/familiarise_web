import { afterEach, vi } from "vitest";
import { registerReauthHandler } from "@/lib/auth/reauth-client";

/** A door's 403 for a sign-in older than 15 minutes, as `fetchWithReauth` reads it. */
export const reauthRequired = () => ({
  ok: false,
  status: 403,
  clone: () => ({ json: async () => ({ code: "REAUTH_REQUIRED" }) }),
  json: async () => ({ code: "REAUTH_REQUIRED" }),
});

// The handler is module-wide, so a stub left behind would approve a later test's sign-in.
afterEach(() => registerReauthHandler(null));

/**
 * Refuses the page's next write for a stale sign-in, then answers as before. The sign-in dialog
 * is answered yes; `writes` holds the body of every write, the refused one first.
 */
export function refuseNextWriteAsStale() {
  const signIn = vi.fn(async () => true);
  registerReauthHandler(signIn);
  const answer = global.fetch;
  const writes: unknown[] = [];
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.method) return answer(input, init);
    writes.push(JSON.parse(String(init.body)));
    return writes.length === 1 ? reauthRequired() : answer(input, init);
  }) as typeof fetch;
  return { signIn, writes };
}
