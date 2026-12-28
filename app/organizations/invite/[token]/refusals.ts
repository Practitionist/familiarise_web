import { AUTH_ERROR_COPY } from "@/lib/labels/auth-errors";
import {
  InvitationRefusalCodeSchema,
  type InvitationRefusalCode,
} from "@/schemas/organizations";

/** The one next step a refusal offers. */
export type RefusalAction =
  | "open-organisation"
  | "dashboard"
  | "sign-in"
  | "switch-account"
  | "verify-email"
  | "expert-setup"
  | "retry";

export interface Refusal {
  title: string;
  text: string;
  action: RefusalAction;
  /** A second, quieter way out. */
  aside?: "stay" | "contact";
}

export interface RefusalFacts {
  /** The organisation's name, when this viewer may know it. */
  organisation: string | null;
  email: string;
}

const USED = (organisation: string) =>
  `If that was you, ${organisation} is in your dashboard. If it wasn’t, tell the person who invited you.`;

const SCREENS: Record<
  Exclude<InvitationRefusalCode, "ONBOARDING_REQUIRED" | "CONSENT_REQUIRED">,
  (facts: RefusalFacts) => Refusal
> = {
  ALREADY_MEMBER: ({ organisation }) => ({
    title: `You’re already in ${organisation ?? "this organisation"}`,
    text: "There’s nothing left to do with this invitation.",
    action: "open-organisation",
  }),
  INVITATION_EXPIRED: () => ({
    title: "This invitation has run out",
    text: "Invitations last 14 days. Ask whoever invited you to send a new one. It takes them a minute.",
    action: "dashboard",
  }),
  INVITATION_ALREADY_ACCEPTED: ({ organisation }) => ({
    title: "This invitation was already used",
    text: USED(organisation ?? "the organisation"),
    action: "dashboard",
    aside: "contact",
  }),
  INVITATION_CANCELLED: () => ({
    title: "This invitation was cancelled",
    text: "Someone at the organisation took it back. If you were expecting to join, ask them for a new one.",
    action: "dashboard",
    aside: "contact",
  }),
  INVITATION_NOT_FOR_YOU: ({ email }) => ({
    title: "This invitation is for another email address",
    text: `You’re signed in as ${email}. Sign in with the address the invitation was sent to, or ask for one to this address.`,
    action: "switch-account",
    aside: "stay",
  }),
  INVITATION_EMAIL_UNVERIFIED: ({ email }) => ({
    title: "Check your email address first",
    text: `We haven’t confirmed ${email} yet. Confirm it with the code we email you, then come back to this page and join.`,
    action: "verify-email",
  }),
  NOT_AN_EXPERT: ({ organisation }) => ({
    title: "You need an expert profile first",
    text: `${organisation ?? "The organisation"} invited you as an expert. Setting up your profile takes a few minutes, and then you come back here to join.`,
    action: "expert-setup",
  }),
  ORG_NOT_ACCEPTING: ({ organisation }) => ({
    title: `${organisation ?? "This organisation"} can’t add people right now`,
    text: "Nothing is wrong on your side. Ask an administrator there, then open this link again.",
    action: "dashboard",
    aside: "contact",
  }),
  ORG_NOT_FOUND: () => ({
    title: "This organisation no longer exists",
    text: "So the invitation can’t be accepted. Ask whoever invited you about it.",
    action: "dashboard",
  }),
  MEMBERSHIP_ERASED: () => ({
    title: "This invitation can’t be accepted",
    text: "This membership was erased. Ask an administrator there for a new invitation.",
    action: "dashboard",
    aside: "contact",
  }),
  INVITATION_NOT_FOUND: () => NOT_WORKING,
};

/** What a signed-out visitor is told of any invitation that can't be used. */
export const NOT_WORKING: Refusal = {
  title: "This link no longer works",
  text: "It may have run out, been used or been taken back. Sign in with the address it was sent to and we can tell you which. Or ask your organisation for a new one.",
  action: "sign-in",
};

export const UNREACHABLE: Refusal = {
  title: "We couldn’t reach Familiarise",
  text: "Nothing was changed. Check your connection and try again.",
  action: "retry",
};

/** The screen for a refused accept, from the server's code and, without one, its status. */
export function refusalFor(
  status: number,
  code: unknown,
  facts: RefusalFacts,
): Refusal {
  const parsed = InvitationRefusalCodeSchema.safeParse(code);
  if (
    parsed.success &&
    parsed.data !== "ONBOARDING_REQUIRED" &&
    parsed.data !== "CONSENT_REQUIRED"
  ) {
    return SCREENS[parsed.data](facts);
  }
  if (status === 401) {
    return {
      title: "Your session has ended",
      text: "Sign in again, and this page comes back.",
      action: "sign-in",
    };
  }
  if (status === 403) {
    // The account guard refuses a suspended account before the invitation is read.
    return {
      title: AUTH_ERROR_COPY.BANNED_USER.title,
      text: AUTH_ERROR_COPY.BANNED_USER.description,
      action: "dashboard",
    };
  }
  return UNREACHABLE;
}
