import { z } from "zod";

const GoogleClaimsSchema = z.object({
  email: z.string(),
  hd: z.string().min(1).optional(),
});

/**
 * Whether the provider itself runs the mailbox it vouches for. Google does for
 * gmail.com (googlemail.com is the same mailbox) and for a Workspace domain (`hd`); a Google account on any other
 * address, and every LinkedIn account, only once confirmed it by mail.
 */
export function providerOwnsMailbox(
  providerId: string | undefined,
  profile: unknown,
): boolean {
  if (providerId !== "google") return false;
  const claims = GoogleClaimsSchema.safeParse(profile);
  if (!claims.success) return false;
  return (
    !!claims.data.hd || /@(gmail|googlemail)\.com$/i.test(claims.data.email)
  );
}
