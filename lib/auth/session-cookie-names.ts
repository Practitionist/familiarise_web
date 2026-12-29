// Better Auth's names: the `__Secure-` prefix rides on https origins and is what lib/auth.ts sets.
// Imports nothing, because the edge middleware reads it.
export const SESSION_TOKEN_COOKIES = [
  "__Secure-better-auth.session_token",
  "better-auth.session_token",
] as const;
