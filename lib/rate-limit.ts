/**
 * Shared rate limiters for API routes and middleware.
 */

import { Ratelimit } from "@upstash/ratelimit";
import redis from "@/lib/redis-edge";
import { NextResponse } from "next/server.js";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { stampedClientIp } from "@/lib/request-ip";

type RatelimitRedis = ConstructorParameters<typeof Ratelimit>[0]["redis"];

// Fail-open budget for one limiter round trip.
const LIMITER_TIMEOUT_MS = 500;

export function makeLimiter(
  requests: number,
  window: `${number} ${"ms" | "s" | "m" | "h" | "d"}`,
  prefix: string,
): Ratelimit {
  return new Ratelimit({
    redis: redis as RatelimitRedis,
    limiter: Ratelimit.slidingWindow(requests, window),
    prefix,
    timeout: LIMITER_TIMEOUT_MS,
  });
}

/** 5 per minute — POST /api/checkout */
export const checkoutLimiter = makeLimiter(5, "1 m", "rl:checkout");
/** 30 per minute — GET /api/checkout/tax-context */
export const checkoutContextLimiter = makeLimiter(
  30,
  "1 m",
  "rl:checkout-context",
);
/** 10 per minute — DELETE and PATCH /api/checkout/pending/[paymentId] */
export const cancelPendingLimiter = makeLimiter(10, "1 m", "rl:cancel-pending");
/** 10 per minute — POST /api/payments/discounts/validate */
export const discountLimiter = makeLimiter(10, "1 m", "rl:discount");
/**
 * 3 per 24 hours per payout account: "Check again", each press a validation RazorpayX charges for. The sliding
 * window weighs the previous day, so a burst across its edge can admit one more.
 */
export const PAYOUT_ACCOUNT_CHECKS_PER_DAY = 3;
export const payoutAccountCheckLimiter = makeLimiter(
  PAYOUT_ACCOUNT_CHECKS_PER_DAY,
  "24 h",
  "rl:payout-account-check",
);
/** 10 per minute — admin/backoffice money operations */
export const moneyOpsLimiter = makeLimiter(10, "1 m", "rl:money-ops");
/** 10 per minute — admin GST outward-supplies register downloads */
export const gstRegisterDownloadLimiter = makeLimiter(
  10,
  "1 m",
  "rl:gst-register-download",
);
/** 10 per minute per expert — GET /api/expert/earnings/export */
export const earningsExportLimiter = makeLimiter(
  10,
  "1 m",
  "rl:earnings-export",
);
/** 10 per minute — admin pipeline mutations */
export const adminMutationLimiter = makeLimiter(10, "1 m", "rl:admin-mutation");
/** 3 per hour — POST /api/newsletter signup (IP-based) */
export const newsletterLimiter = makeLimiter(3, "1 h", "rl:newsletter");
/** 30 per minute per IP — GET /api/calendar/[appointmentId], the signed .ics link */
export const calendarLimiter = makeLimiter(30, "1 m", "rl:calendar");
/** 3 per 24 hours — POST /api/referrals/apply */
export const referralApplyLimiter = makeLimiter(3, "24 h", "rl:referral-apply");
/** 5 per hour per user — POST /api/referrals/code/customize */
export const referralCustomizeLimiter = makeLimiter(
  5,
  "1 h",
  "rl:referral-customize",
);
/** 30 per hour per user — GET /api/referrals/expert-link */
export const expertLinkLimiter = makeLimiter(30, "1 h", "rl:expert-link");
/** 1 per 24 hours per appointment — POST /api/bookings/consultations/[id]/remind */
export const remindLimiter = makeLimiter(1, "24 h", "rl:remind");
/** 5 per hour — support-tickets, feedbacks, reviews, report */
export const spamLimiter = makeLimiter(5, "1 h", "rl:spam");
/** 60 per hour — non-escalating support decision-tree button choices */
export const supportTurnLimiter = makeLimiter(60, "1 h", "rl:support-turn");
/** 20 per hour — review composer writes */
export const reviewWriteLimiter = makeLimiter(20, "1 h", "rl:review-write");
/**
 * 1,500 per minute per IP — POST /api/meetings/[id]/join, an abuse backstop only:
 * 200 attendees on one NAT make about 5 calls each as a room opens. See `meetingJoinLimiter`.
 */
export const streamJoinLimiter = makeLimiter(1500, "1 m", "rl:stream-join");
/** 10 per minute per user — POST /api/meetings/[id]/join (after authentication) */
export const meetingJoinLimiter = makeLimiter(10, "1 m", "rl:meeting-join");
/** 60 per minute — authenticated Stream reads/writes */
export const streamApiLimiter = makeLimiter(60, "1 m", "rl:stream-api");
/** 10 per minute per user — meeting room controls: end, extend, reopen, live */
export const meetingControlLimiter = makeLimiter(
  10,
  "1 m",
  "rl:meeting-control",
);
/** 60 per minute per user — stage grant/revoke, one request per attendee a host clears from the queue */
export const meetingStageLimiter = makeLimiter(60, "1 m", "rl:meeting-stage");
/** 30 per minute per user — in-call Q&A and stage chat writes */
export const meetingQaLimiter = makeLimiter(30, "1 m", "rl:meeting-qa");
/** 3 per 5 minutes per user — POST /api/stream/recordings/sync */
export const streamRecordingSyncLimiter = makeLimiter(
  3,
  "5 m",
  "rl:stream-recording-sync",
);
/** 10 per hour — POST /api/scheduling/request-for-approval */
export const requestApprovalLimiter = makeLimiter(
  10,
  "1 h",
  "rl:request-approval",
);
/** 60 per minute — GET /api/user/experts, GET /api/experts/search */
export const searchLimiter = makeLimiter(60, "1 m", "rl:search");
/** 20 per minute — GET /api/trials/check-eligibility */
export const eligibilityLimiter = makeLimiter(20, "1 m", "rl:eligibility");
/** 30 per minute — /api/scheduling/availability/* */
export const availabilityLimiter = makeLimiter(30, "1 m", "rl:availability");
/** 120 per minute per IP — GET /api/scheduling/availability-with-allocation/[expertId] */
export const availabilityGridLimiter = makeLimiter(
  120,
  "1 m",
  "rl:availability-grid",
);
/** 30 per minute — GET /api/participants/{class,webinar}/[id] */
export const participantReadLimiter = makeLimiter(30, "1 m", "rl:participants");
/** 10 per minute — event mutations: /api/bookings/* POST/PATCH */
export const eventMutationLimiter = makeLimiter(10, "1 m", "rl:event-mutation");
/** 5 per 10 minutes per (appointment, user) — /api/appointments/[id]/reschedule* (#1497) */
export const rescheduleAppointmentLimiter = makeLimiter(
  5,
  "10 m",
  "rl:reschedule-appt",
);
/** 10 per minute per user — document upload POSTs */
export const documentUploadLimiter = makeLimiter(
  10,
  "1 m",
  "rl:document-upload",
);
/** Per user per minute, presign and commit apart: a bulk upload of a booking's 20-file cap fits each. */
export const documentUploadUrlLimiter = makeLimiter(
  20,
  "1 m",
  "rl:document-upload-url",
);
export const documentCommitLimiter = makeLimiter(
  20,
  "1 m",
  "rl:document-commit",
);
/** 30 per minute per user — bulk document review */
export const documentReviewLimiter = makeLimiter(
  30,
  "1 m",
  "rl:document-review",
);
/** 10 per minute per user — onboarding terminal submit */
export const onboardingSubmitLimiter = makeLimiter(
  10,
  "1 m",
  "rl:onboarding-submit",
);
/** 30 per minute per user — onboarding draft autosave */
export const onboardingDraftLimiter = makeLimiter(
  30,
  "1 m",
  "rl:onboarding-draft",
);
/** 30 per hour per user — POST /api/user/content/tags */
export const skillTagLimiter = makeLimiter(30, "1 h", "rl:skill-tag");
/** 10 per hour per user — POST /api/verification/submit + /resubmit */
export const verificationSubmitLimiter = makeLimiter(
  10,
  "1 h",
  "rl:verification-submit",
);
/** 10 per hour per user — a new blog submission or a new version of one */
export const blogSubmitLimiter = makeLimiter(10, "1 h", "rl:blog-submit");
/** 120 per 15 minutes per IP — /api/user/sessions* except /current */
export const sessionMgmtLimiter = makeLimiter(120, "15 m", "rl:session-mgmt");
/** 60 per 15 minutes per user — /api/user/sessions* */
export const sessionMgmtUserLimiter = makeLimiter(
  60,
  "15 m",
  "rl:session-mgmt-user",
);
/** 120 per 15 minutes per staff user — /api/admin/users/[userId]/sessions* */
export const adminSessionAccessLimiter = makeLimiter(
  120,
  "15 m",
  "rl:admin-session-access",
);
/** 20 per hour per org — POST /api/organizations/[orgId]/billing-account/wallet/top-ups */
export const orgWalletTopUpLimiter = makeLimiter(
  20,
  "1 h",
  "rl:org-wallet-topup",
);
/** 20 per hour per org — POST /api/organizations/[orgId]/invitations */
export const orgInviteLimiter = makeLimiter(20, "1 h", "rl:org-invite");
/** 10 per hour per inviting user — POST /api/collaborations/{webinar,class}/[planId] */
export const collaboratorInviteLimiter = makeLimiter(
  10,
  "1 h",
  "rl:collab-invite",
);
/** 5 per minute per org — outbound webhook CRUD + secret rotation */
export const orgWebhookLimiter = makeLimiter(5, "1 m", "rl:org-webhook");
/** 1 per 24h per org — POST /api/organizations/[orgId]/data-exports */
export const orgDataExportLimiter = makeLimiter(
  1,
  "24 h",
  "rl:org-data-export",
);
/** 1000 per hour per IP (offices share one NAT address) — GET /api/auth/sso/domain-check */
export const ssoDomainCheckLimiter = makeLimiter(
  1000,
  "1 h",
  "rl:sso-domain-check",
);
/** 60 per hour per IP — POST /api/organizations/invitations/accept */
export const inviteAcceptIpLimiter = makeLimiter(
  60,
  "1 h",
  "rl:org-invite-accept",
);
export const inviteAcceptLimiter = inviteAcceptIpLimiter;
/** 30 per minute per IP — GET /api/invitations/preview */
export const invitePreviewLimiter = makeLimiter(30, "1 m", "rl:invite-preview");
/** 10 per minute per IP — GET /api/referrals/code/check/[code] */
export const referralCheckLimiter = makeLimiter(10, "1 m", "rl:referral-check");
/** 20 per hour per admin — POST /api/admin/team/members and setup-link */
export const staffCreateLimiter = makeLimiter(
  20,
  "1 h",
  "rl:platform:staff-create",
);

/** 5 per 15 minutes per user — POST /api/user/reauthenticate (password and TOTP guesses) */
export const reauthLimiter = makeLimiter(5, "15 m", "rl:reauth");
/** 3 per 24 hours per account — POST /api/auth/two-factor-recovery/request */
export const twoFactorRecoveryLimiter = makeLimiter(
  3,
  "24 h",
  "rl:2fa-recovery",
);

/** 5 per hour per account — POST /api/user/email-change, each one a code mailed to an address the person types */
export const emailChangeLimiter = makeLimiter(5, "1 h", "rl:email-change");
/** 10 per 15 minutes per IP and door — the signed-out doors that undo a change of email */
export const emailChangeUndoLimiter = makeLimiter(
  10,
  "15 m",
  "rl:email-change-undo",
);

/** 10 per 15 minutes per IP and door — the signed-out doors behind privacy mail, /api/privacy/* */
export const privacyLinkLimiter = makeLimiter(10, "15 m", "rl:privacy-link");

/** 600 per minute per IP — /api/mobile/v1*, an abuse backstop at the edge: a mobile carrier shares addresses */
export const mobileApiIpLimiter = makeLimiter(600, "1 m", "rl:mobile-ip");
/** 100 per 15 minutes per IP and door — the /api/mobile/v1/auth doors that take a password, code or ID token */
export const mobileSignInIpLimiter = makeLimiter(
  100,
  "15 m",
  "rl:mobile-sign-in-ip",
);
/** 40 per hour per IP and door — the /api/mobile/v1/auth doors that send mail */
export const mobileMailIpLimiter = makeLimiter(40, "1 h", "rl:mobile-mail-ip");
/** 5 per hour per address digest and purpose — codes the app asks for */
export const mobileCodeLimiter = makeLimiter(5, "1 h", "rl:mobile-code");

/** 60 per minute per creator — upload URL plus commit for a full 20-file product, with retry headroom */
export const digitalProductUploadLimiter = makeLimiter(
  60,
  "1 m",
  "rl:digital-product-upload",
);
/**
 * ~30 per 10 minutes per user — digital product file downloads. Upstash's
 * sliding window floors the previous bucket's weighted count, so a burst
 * straddling a bucket boundary can admit one or two more.
 */
export const digitalProductDownloadLimiter = makeLimiter(
  30,
  "10 m",
  "rl:digital-product-download",
);

/**
 * Seconds until the sliding window admits the caller again, floored at 1.
 */
export function retryAfterSeconds(
  resetAtMs: number,
  nowMs = Date.now(),
): number {
  if (!Number.isFinite(resetAtMs)) return 1;
  return Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
}

/**
 * Apply rate limit to a request.
 * Returns a 429 NextResponse if exceeded, otherwise null.
 */
export async function applyRateLimit(
  limiter: Ratelimit,
  identifier: string,
  scope?: string,
): Promise<NextResponse | null> {
  try {
    const { success, remaining, reset } = await limiter.limit(identifier);
    if (!success) {
      const retryAfter = retryAfterSeconds(reset);
      return NextResponse.json(
        {
          error: "Too many requests. Please try again later.",
          code: "RATE_LIMITED",
          ...(scope ? { scope } : {}),
          retryAfterSeconds: retryAfter,
        },
        {
          status: 429,
          headers: {
            "X-RateLimit-Remaining": String(remaining),
            "Retry-After": String(retryAfter),
          },
        },
      );
    }
    return null;
  } catch (error) {
    captureThrottled("rate-limit:applyRateLimit", error, {
      subsystem: "rate-limit",
      op: "applyRateLimit",
      expected: false,
    });
    return null;
  }
}

/** For route handlers: the client IP middleware stamped on the request. */
export function getClientIp(req: {
  headers: { get(name: string): string | null };
}): string {
  return stampedClientIp(req.headers);
}

/**
 * Returns true when an IP value is safe to bypass rate-limiting on
 * (localhost or unknown_ip in non-production environments only).
 */
export function isBypassableIp(ip: string): boolean {
  if (process.env.NODE_ENV === "production") return false;
  return ip === "::1" || ip === "127.0.0.1" || ip === "unknown_ip";
}
