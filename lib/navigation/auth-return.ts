/**
 * The sign-in and sign-up links of a visitor in the middle of a booking.
 * `callbackUrl` is where they go once signed in; `returnTo` is the page with
 * their picked time on it, for a visitor who wants to go back instead.
 */
import { z } from "zod";

import { safeSameOriginPath } from "./safe-path";

type AuthPage = "signin" | "signup" | "forgot-password" | "reset-password";

export function authHref(
  page: AuthPage,
  callbackUrl: string | null,
  returnTo?: string | null,
): string {
  const query = new URLSearchParams();
  if (callbackUrl) query.set("callbackUrl", callbackUrl);
  if (returnTo) query.set("returnTo", returnTo);
  const search = query.toString().replace(/\+/g, "%20");
  return `/auth/${page}${search ? `?${search}` : ""}`;
}

/** Where a password reset ends, read from Better Auth's reset URL, whose `callbackURL` is the `redirectTo` our page asked with. */
export function resetReturnPath(resetUrl: string): string | null {
  if (!URL.canParse(resetUrl)) return null;
  const page = safeSameOriginPath(
    new URL(resetUrl).searchParams.get("callbackURL"),
  );
  if (!page) return null;
  return safeSameOriginPath(
    new URL(page, resetUrl).searchParams.get("callbackUrl"),
  );
}

/** The onboarding wizard, coming back to `callbackUrl`; its guard sends org members and invitees on to the gate. */
export function onboardingHref(callbackUrl: string): string {
  return `/form/onboarding?callbackUrl=${encodeURIComponent(callbackUrl)}`;
}

const pickedTimeSchema = z.object({
  action: z.literal("book"),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
});

export interface PickedTimeReturn {
  /** The expert's page with the booking dialog open on the picked time. */
  href: string;
  startsAt: Date;
  endsAt: Date;
}

/** The picked time a `returnTo` names, or null when it is not an expert page's booking link on this site. */
export function pickedTimeReturn(
  returnTo: string | null | undefined,
): PickedTimeReturn | null {
  const href = safeSameOriginPath(returnTo);
  if (!href?.startsWith("/explore/experts/")) return null;
  const query = new URL(href, "https://return.invalid").searchParams;
  const parsed = pickedTimeSchema.safeParse(Object.fromEntries(query));
  if (!parsed.success) return null;
  return {
    href,
    startsAt: new Date(parsed.data.startsAt),
    endsAt: new Date(parsed.data.endsAt),
  };
}
