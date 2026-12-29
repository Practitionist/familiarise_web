/**
 * Centralized OAuth provider configuration.
 *
 * To add or remove a provider:
 * 1. Add/remove entry here
 * 2. Add/remove icon in `components/auth/auth-icons.tsx` + PROVIDER_ICONS map
 * 3. Set the provider's env vars (CLIENT_ID + CLIENT_SECRET)
 * 4. Decide in `lib/auth/identity-policy.ts` whether it runs the mailboxes it vouches for
 */
export const AUTH_PROVIDERS = [
  {
    id: "google" as const,
    label: "Google",
  },
  {
    id: "linkedin" as const,
    label: "LinkedIn",
  },
] as const;

export type AuthProviderId = (typeof AUTH_PROVIDERS)[number]["id"];
