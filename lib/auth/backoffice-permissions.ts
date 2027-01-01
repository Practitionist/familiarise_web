import type { PlatformRole } from "@prisma/client";

/**
 * Back-office permission matrix — the single source of truth for which
 * PlatformRole can access which internal surface. The sidebar (visibility), the
 * page guards, and the API routes all consume THIS map, so a surface can no
 * longer drift into "tab shown, page redirects, API 403s" states. Same
 * contract as `lib/auth/org-permissions.ts`; see that file for the reasoning
 * behind a matrix over a rank ladder.
 *
 * Admin and staff share one `(backoffice)/[tree]` route tree, so the access
 * difference between them lives here and nowhere else.
 *
 * Policy, stated once:
 *   - STAFF own support end-to-end: tickets, feedback, moderation,
 *     appointments, and user verification. This is the job.
 *   - STAFF READ every money surface, because a support agent who can't see
 *     a payment can't resolve a billing ticket. Their only money writes are
 *     a support-case payout hold and refunds within the limits of
 *     `lib/support/money-policy.ts`, which bound every door that refunds: a
 *     support-case refund, a platform cancel, a seat removal, and a session
 *     outcome or class-session cancel whose refund a job may send later.
 *   - STAFF READ lists on screen and ADMIN alone takes one away as a file: a
 *     download holds thousands of people's details and leaves our control.
 *   - STAFF READ recording metadata and ADMIN alone can play a recording.
 *     The asymmetry is deliberate: the session content is the
 *     customer's, not the operator's, and nothing a support agent does with a
 *     replay ticket requires watching the session.
 *   - ADMIN alone executes money above the staff limits (refunds, payouts,
 *     settlements, clawbacks, chargeback responses, mentorship changes),
 *     owns org lifecycle and platform config, and takes the destructive user
 *     actions (ban, role change). Staff are interns and employees with
 *     turnover; irreversible actions concentrate on the account that answers
 *     for them.
 *
 * One admin's call is final on every money action, behind step-up, budget and the
 * audit log; no rule depends on how many ADMIN accounts exist.
 */

export type BackofficeSurface =
  // Support — the staff remit, full read+write.
  | "tickets.manage"
  | "threads.manage"
  | "feedback.manage"
  | "moderation.manage"
  // Case-linked booking chat access: the audited transcript read and the visible intervention.
  | "supportChat.read"
  | "supportChat.intervene"
  | "engineering.escalate"
  // Operations — booking-side triage and user verification.
  | "appointments.manage"
  // Lifting an organiser or conduct removal so the attendee may register again.
  | "appointments.liftSeatRemoval"
  | "newsletter.manage"
  | "leads.manage"
  | "users.read"
  | "users.verify"
  | "users.moderate"
  // Removing a stale company sign-in from an account when an organisation's owner asks.
  | "users.unlinkSso"
  // Articles experts submit for the blog: read, decide, mark published.
  | "blog.review"
  // Operator roster: split from users.read because 2FA state and live sessions
  // are reconnaissance; its mutations deliberately reuse users.moderate.
  | "team.read"
  // Recordings: metadata and playback are different acts with different blast radii.
  | "recordings.read"
  | "recordings.play"
  // Money: staff read, admin executes; .read grants keep billing tickets resolvable.
  | "payments.read"
  | "payments.manage"
  | "refunds.read"
  | "refunds.manage"
  // Bounded money: staff within lib/support/money-policy.ts, admin above it.
  | "supportRefunds.executeBounded"
  | "supportHolds.manage"
  | "appointments.cancelForPlatform"
  | "disputes.read"
  | "disputes.manage"
  | "invoices.read"
  | "invoices.manage"
  | "mentorships.read"
  | "mentorships.manage"
  | "payouts.read"
  | "payouts.manage"
  | "referrals.read"
  | "referrals.manage"
  | "approvalPayments.manage"
  | "tds.read"
  // Class-series doors: support moves vs money moves.
  | "classSeries.support"
  | "classSeries.money"
  // Declared platform incidents: staff review them, admin declares and settles.
  | "incidents.read"
  | "incidents.declare"
  // The console's audit log; staff read only their own rows.
  | "opsLog.read"
  // Any list or register as a CSV or bulk file, on top of the list's own surface.
  | "lists.export"
  // Platform: org lifecycle, comms, and system control.
  | "organizations.manage"
  | "announcements.manage"
  | "analytics.read"
  // The platform trial-price floor every expert prices above.
  | "trialPricing.manage"
  // Discount codes: who may create a code and change what it gives.
  | "discounts.manage"
  | "systemJobs.manage"
  | "maintenance.manage"
  // Call, screen-share and recording quality: a cost lever staff and admin both own.
  | "videoConfig.manage"
  // Erasure requests, data breaches and failed emails.
  | "compliance.manage"
  // The second say on a deletion a colleague opened.
  | "erasures.secondCheck"
  // The newsletter mass send, split from triaging the list.
  | "newsletter.send";

const roles = (...list: PlatformRole[]): ReadonlySet<PlatformRole> =>
  new Set<PlatformRole>(list);

// Named tiers so the matrix reads as policy, not repetition.
const OPERATORS = roles("ADMIN", "STAFF");
const ADMIN_ONLY = roles("ADMIN");

export const BACKOFFICE_PERMISSIONS: Record<
  BackofficeSurface,
  ReadonlySet<PlatformRole>
> = {
  // Support: staff's core job; only the engineering escalation is admin-only.
  "tickets.manage": OPERATORS,
  // The per-appointment conversation inbox, same remit as the ticket queue.
  "threads.manage": OPERATORS,
  "feedback.manage": OPERATORS,
  "moderation.manage": OPERATORS,
  // Both need a HUMAN case with a linked booking, a reason and step-up; every read is logged.
  "supportChat.read": OPERATORS,
  // Seats a visible "Familiarise Support" member; never silent, removed at resolution.
  "supportChat.intervene": OPERATORS,
  "engineering.escalate": ADMIN_ONLY,

  // Operations — staff triage bookings and clear the verification queue.
  // `users.moderate` (ban / role change / delete) is the one exception:
  // irreversible and account-destroying, so admin-only.
  "appointments.manage": OPERATORS,
  // Support's call on who may come back; it moves no money and records no verdict.
  "appointments.liftSeatRemoval": OPERATORS,
  // The page lists every subscriber's email and staff have no send role.
  "newsletter.manage": ADMIN_ONLY,
  // Enterprise sales pipeline triage. Admin-only: staff are support, and the
  // shared tree would otherwise hand them a working Leads page.
  "leads.manage": ADMIN_ONLY,
  "users.read": OPERATORS,
  "users.verify": OPERATORS,
  "users.moderate": ADMIN_ONLY,
  // Support checks that it is the same person; the door also needs an owner's own case.
  "users.unlinkSso": OPERATORS,
  // The doors keep approving a sensitive article, and clearing that flag, for admin.
  "blog.review": OPERATORS,
  // The roster is readable by operators, mutated by admin only
  // (through `users.moderate`).
  "team.read": OPERATORS,

  // A recording is the single most sensitive artefact the platform
  // holds: the full audio and video of a private 1:1 between a learner and
  // an expert, neither of whom consented to an operator watching it.
  // Staff resolve "my replay is missing" tickets, and every fact they need for
  // that (status, storage location, duration, expiry) is metadata — none of it
  // requires playback. So staff read the record and admin alone can watch it.
  // Both grants are audited at the route; see lib/stream/recording-operator-access.ts.
  "recordings.read": OPERATORS,
  "recordings.play": ADMIN_ONLY,

  // Money — read for context, mutate only as admin. Staff read payouts to
  // answer "where is my payout" tickets; every payout
  // and earnings mutation stays `payouts.manage`. Approval payments and TDS
  // have no staff-facing read: they have no support use case.
  "payments.read": OPERATORS,
  "payments.manage": ADMIN_ONLY,
  "refunds.read": OPERATORS,
  "refunds.manage": ADMIN_ONLY,
  // The door applies the staff limits; holding the surface is not the limit.
  "supportRefunds.executeBounded": OPERATORS,
  "supportHolds.manage": OPERATORS,
  "appointments.cancelForPlatform": OPERATORS,
  "disputes.read": OPERATORS,
  "disputes.manage": ADMIN_ONLY,
  "invoices.read": OPERATORS,
  "invoices.manage": ADMIN_ONLY,
  "mentorships.read": OPERATORS,
  "mentorships.manage": ADMIN_ONLY,
  "payouts.read": OPERATORS,
  "payouts.manage": ADMIN_ONLY,
  "referrals.read": OPERATORS,
  "referrals.manage": ADMIN_ONLY,
  "approvalPayments.manage": ADMIN_ONLY,
  "tds.read": ADMIN_ONLY,
  // Staff decide a session's outcome and cancel one for a host within their refund
  // limits, grant a make-up and flag reliability; a door that refunds outside those
  // limits (skip, series cancel, sweeps) is admin's.
  "classSeries.support": OPERATORS,
  "classSeries.money": ADMIN_ONLY,
  "incidents.read": OPERATORS,
  "incidents.declare": ADMIN_ONLY,
  "opsLog.read": OPERATORS,
  // One document for one case, such as an invoice PDF, is not a list and needs only its own surface.
  "lists.export": ADMIN_ONLY,

  // Platform — org lifecycle and system control are admin's remit.
  // Announcements are platform-wide outbound comms, so admin-only too.
  // Analytics stays open to staff; the page itself serves an ops slice.
  "organizations.manage": ADMIN_ONLY,
  "announcements.manage": ADMIN_ONLY,
  "analytics.read": OPERATORS,
  // A platform price rule, so admin's like the rest of platform config.
  "trialPricing.manage": ADMIN_ONLY,
  // A code takes money off every order that uses it, so it is admin's too.
  "discounts.manage": ADMIN_ONLY,
  "systemJobs.manage": ADMIN_ONLY,
  "maintenance.manage": ADMIN_ONLY,
  "videoConfig.manage": ADMIN_ONLY,
  // Personal-data obligations (DPDP erasure, breach notices) and
  // the failed-email retry queue are admin's; staff read none of it.
  "compliance.manage": ADMIN_ONLY,
  // The door keeps out whoever opened the request, so with one admin a staff member decides.
  "erasures.secondCheck": OPERATORS,
  // A mass send is an audited action with a reason.
  "newsletter.send": ADMIN_ONLY,
};

/**
 * Whether a role holds a backoffice surface.
 *
 * The role is nullable because the session carries it as a string that may
 * name a role the schema does not define; such a role holds no surface, so it
 * is refused rather than forced into a valid enum member.
 */
export function hasBackofficePermission(
  role: PlatformRole | null,
  surface: BackofficeSurface,
): boolean {
  return role !== null && BACKOFFICE_PERMISSIONS[surface].has(role);
}
