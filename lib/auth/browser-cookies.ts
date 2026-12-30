import type { BetterAuthPlugin } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { isMobileRequest } from "@/lib/mobile/v1/request-scope";

/**
 * `nextCookies()` copies every Set-Cookie of an `auth.api` call onto the
 * response Next sends. A door of the app hands its token over in the body, so
 * there the plugin stays silent and no Set-Cookie leaves.
 */
export function browserCookies(): BetterAuthPlugin {
  const plugin = nextCookies();
  return {
    ...plugin,
    hooks: {
      ...plugin.hooks,
      after: plugin.hooks.after.map((hook) => ({
        ...hook,
        matcher: () => !isMobileRequest(),
      })),
    },
  };
}
