/**
 * The Novu plan caps the workflows per environment (billing-guardrails novu
 * reference) far below the app's 113 events, so events are grouped into
 * FAMILIES — one per audience-and-opt-out — and each family is delivered by one
 * Novu workflow, which several may share. The event travels as `payload.event`;
 * the app triggers by event id and `toWire` maps it to the workflow.
 */

import type { NOVU_WORKFLOWS } from "../workflows";
import type { NovuWorkflowId, PreferenceCategory } from "./types";

export type FamilyId =
  | "appointment"
  | "session-media"
  | "payment"
  | "refund"
  | "payout"
  | "referral"
  | "mentorship"
  | "trial"
  | "support-ticket"
  | "feedback"
  | "account"
  | "collaborator"
  | "platform"
  | "org-billing"
  | "org-membership"
  | "org-program";

export type Family = {
  id: FamilyId;
  name: string;
  description: string;
  category: PreferenceCategory | null;
};

/** Three small tables rather than one array of objects: Sonar's copy-paste
 *  detector normalises literals and reads sixteen same-shaped entries as a
 *  duplicated block. */
const FAMILY_NAME: Record<FamilyId, string> = {
  appointment: "Appointments",
  "session-media": "Session recordings & documents",
  payment: "Payments",
  refund: "Refunds & disputes",
  payout: "Payouts",
  referral: "Referrals",
  mentorship: "Mentorships",
  trial: "Trial sessions",
  "support-ticket": "Support cases",
  feedback: "Feedback & reviews",
  account: "Account",
  collaborator: "Collaborators",
  platform: "Platform",
  "org-billing": "Organisation billing",
  "org-membership": "Organisation membership",
  "org-program": "Organisation programmes",
};

const FAMILY_CATEGORY: Record<FamilyId, PreferenceCategory | null> = {
  appointment: "APPOINTMENTS",
  "session-media": "APPOINTMENTS",
  payment: "PAYMENTS",
  refund: "PAYMENTS",
  payout: "PAYMENTS",
  referral: "PAYMENTS",
  mentorship: "MENTORSHIPS",
  trial: "TRIALS",
  "support-ticket": "SUPPORT",
  feedback: "FEEDBACK",
  account: null,
  collaborator: "APPOINTMENTS",
  platform: null,
  "org-billing": "ORG_BILLING",
  "org-membership": "ORG_MEMBERSHIP",
  "org-program": "ORG_PROGRAM",
};

const FAMILY_DESCRIPTION: Record<FamilyId, string> = {
  appointment: "Booking lifecycle for both parties.",
  "session-media":
    "What a session produced: session recordings and shared documents, and uploads that did not finish.",
  payment: "The payer's money going out.",
  refund: "Money contested or coming back; expert and ops.",
  payout:
    "The expert's earnings becoming available and leaving for their bank.",
  referral: "Referral credits earned and granted.",
  mentorship: "Mentorship lifecycle.",
  trial: "Free-trial lifecycle.",
  "support-ticket": "Ops-facing and owner-facing support case events.",
  feedback:
    "Product feedback to admins; reviews to experts and product sellers; replies and one rating reminder to product buyers.",
  account: "Verification, security, moderation and applications. No opt-out.",
  collaborator:
    "Co-hosting invitations and team changes on a plan, and a co-host change told to its seat holders.",
  platform:
    "Announcements and compliance alerts. Announcements follow the in-app switches; only required workflows are forced.",
  "org-billing": "Invoices, contracts, wallet, payouts and member overages.",
  "org-membership": "Roster and single sign-on.",
  "org-program": "Entitlement, seats, capacity, renewals and exports.",
};

export const FAMILIES: readonly Family[] = (
  Object.keys(FAMILY_NAME) as FamilyId[]
).map((id) => ({
  id,
  name: FAMILY_NAME[id],
  description: FAMILY_DESCRIPTION[id],
  category: FAMILY_CATEGORY[id],
}));

/** A Novu workflow: the id bells are triggered on and the families it delivers. */
export type WireWorkflow = {
  id: string;
  name: string;
  description: string;
  families: readonly FamilyId[];
};

/** Families delivered by one workflow to fit the plan's cap; every other family has its own, under its id. */
const SHARED_WORKFLOWS: readonly Omit<WireWorkflow, "description">[] = [
  {
    id: "subscription",
    name: "Appointments and mentorships",
    families: ["appointment", "mentorship"],
  },
];

export const WIRE_WORKFLOWS: readonly WireWorkflow[] = FAMILIES.flatMap(
  ({ id, name, description }) => {
    const shared = SHARED_WORKFLOWS.find((w) => w.families.includes(id));
    if (!shared) return [{ id, name, description, families: [id] }];
    // Listed once, where its first family stands.
    if (shared.families[0] !== id) return [];
    const joined = shared.families.map((f) => FAMILY_DESCRIPTION[f]).join(" ");
    return [{ ...shared, description: joined }];
  },
);

type Ids = typeof NOVU_WORKFLOWS;

export const EVENT_FAMILY: Record<Ids[keyof Ids], FamilyId> = {
  "appointment-booked": "appointment",
  "appointment-partially-scheduled": "appointment",
  "appointment-cancelled": "appointment",
  "class-session-cancelled": "appointment",
  "class-makeup-scheduled": "appointment",
  "class-session-refunded": "appointment",
  "class-exit-available": "appointment",
  "session-outcome-proposed": "appointment",
  "session-outcome-reviewed": "appointment",
  "session-missed-recording": "appointment",
  "window-opened": "appointment",
  "event-seat-opened": "appointment",
  "event-seats-sold": "appointment",
  "class-dates-low": "appointment",
  "class-dates-added": "appointment",
  "appointment-rescheduled": "appointment",
  "appointment-reminder": "appointment",
  "session-host-live": "appointment",
  "appointment-completed": "appointment",
  "new-booking-request": "appointment",
  "chat-unread-digest": "appointment",

  "recording-available": "session-media",
  "recording-failed": "session-media",
  "recording-removed": "session-media",
  "recording-expiring": "session-media",
  "upload-closed": "session-media",
  "document-uploaded": "session-media",
  "document-reviewed": "session-media",

  "payment-link": "payment",
  "payment-success": "payment",
  "payment-failed": "payment",
  "referral-credits-applied": "payment",

  "refund-requested": "refund",
  "refund-processed": "refund",
  "refund-failed": "refund",
  "dispute-created": "refund",
  "dispute-updated": "refund",
  "dispute-resolved": "refund",

  "earnings-available": "payout",
  "payout-processed": "payout",
  "payout-failed": "payout",
  "payout-clawback": "payout",

  "referral-bonus-earned": "referral",
  "referee-welcome-bonus": "referral",

  "mentorship-started": "mentorship",
  "mentorship-cancelled": "mentorship",
  "mentorship-renewed": "mentorship",
  "mentorship-unallocated-refunded": "mentorship",

  "trial-session-scheduled": "trial",
  "trial-session-completed": "trial",
  "trial-session-cancelled": "trial",
  "trial-refunded": "trial",

  "support-ticket-created": "support-ticket",
  "support-ticket-received": "support-ticket",
  "support-ticket-activity": "support-ticket",
  "support-ticket-update": "support-ticket",
  "support-ticket-response": "support-ticket",

  "feedback-received": "feedback",
  "moderation-report-outcome": "feedback",
  "platform-feedback-update": "feedback",
  "new-review-received": "feedback",
  "review-excluded-from-rating": "feedback",
  "product-review-received": "feedback",
  "product-review-replied": "feedback",
  "product-review-reminder": "feedback",

  "account-security-notice": "account",
  "verification-status-changed": "account",
  "blog-submission-status": "account",
  "new-expert-application": "account",
  "moderation-warning": "account",
  "content-removed-notice": "account",
  "account-suspended": "account",
  "account-banned": "account",

  "collaborator-invited": "collaborator",
  "collaborator-accepted": "collaborator",
  "collaborator-removed": "collaborator",
  "collaborator-declined": "collaborator",
  "collaborator-withdrawn": "collaborator",
  "collaborator-invite-expired": "collaborator",
  "collaborator-terms-changed": "collaborator",
  "collaborator-invite-expiring": "collaborator",
  "plan-cohost-joined": "collaborator",
  "plan-cohost-left": "collaborator",

  "general-announcement": "platform",
  "compliance-deadline-alert": "platform",

  "org-invoice-issued": "org-billing",
  "org-invoice-paid": "org-billing",
  "org-invoice-overdue": "org-billing",
  "org-wallet-topup-confirmed": "org-billing",
  "org-wallet-low": "org-billing",
  "org-payout-completed": "org-billing",
  "org-payout-failed": "org-billing",
  "org-payout-reversed": "org-billing",
  "org-payout-clawback": "org-billing",
  "org-member-overage-timed-out": "org-billing",
  "org-program-overage-due": "org-billing",
  "org-contract-status-changed": "org-billing",

  "org-created": "org-membership",
  "org-invite-sent": "org-membership",
  "org-invite-accepted": "org-membership",
  "org-role-changed": "org-membership",
  "org-member-removed": "org-membership",
  "org-deactivated": "org-membership",
  "org-expert-removed": "org-membership",
  "org-sso-provider-submitted": "org-membership",
  "org-sso-provider-decided": "org-membership",
  "org-sso-provider-deleted": "org-membership",

  "org-seat-assigned": "org-program",
  "org-seat-revoked": "org-program",
  "org-program-exhausted": "org-program",
  "org-program-cap-near": "org-program",
  "org-license-renewal-upcoming": "org-program",
  "org-data-export-ready": "org-program",
};

export function familyOf(event: NovuWorkflowId): FamilyId {
  return EVENT_FAMILY[event];
}

/** The Novu workflow an event is triggered on. */
export function wireWorkflowOf(event: NovuWorkflowId): WireWorkflow {
  const family = EVENT_FAMILY[event];
  const workflow = WIRE_WORKFLOWS.find((w) => w.families.includes(family));
  if (!workflow) {
    throw new Error(`Novu: "${event}" has no workflow family`);
  }
  return workflow;
}
