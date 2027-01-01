/**
 * GET   /api/organizations/[orgId]/payouts/[payoutId]
 * PATCH /api/organizations/[orgId]/payouts/[payoutId]
 *
 * GET returns one payout, who prepared it and what this viewer may do with it;
 * its bookings are `…/earnings?payoutId=`. PATCH is narrow: it permits only
 * manual admin transitions that don't require bank-side interaction. Real state
 * transitions (APPROVED → PROCESSING → COMPLETED) come from the payout cron
 * that talks to the gateway.
 *
 * Allowed manual transitions are the shared PAYOUT_ALLOWED_FROM map's
 * (#1846 SM-B12), applied through transitionOrgPayout:
 *   PENDING  → APPROVED   (sign-off; the cron pays only APPROVED, #1851)
 *   PENDING  → CANCELLED  (releases the BATCHED earnings back to READY; never
 *                          while Familiarise holds the payout, or its earnings
 *                          could be prepared again without the hold)
 * An APPROVED payout cannot be cancelled: after sign-off it can only fail or
 * be reversed. A FAILED payout is terminal: its earnings were released when
 * it failed.
 *
 * #1851 decision 4 — approval takes two people when the org has two: the
 * member who created a batch cannot approve it while another ACTIVE
 * `payouts.approve` holder exists. A one-person org self-approves by typing
 * its slug (`confirmSelfApproval`), and the audit row says so.
 *
 * A payout that takes the org above ₹50,000, counting approved payouts not paid
 * yet at any age and those paid in the last 30 days, or was minted within 7 days of the payout account changing, stays PENDING
 * after the org's approval until a Familiarise admin co-approves it
 * (`POST /api/admin/org-payouts/[id]/approve`).
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import type { OrgRole } from "@prisma/client";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { classifySelfApproval } from "@/lib/enterprise/org-payout-approval";
import { readOrgPayout } from "@/lib/data/org-payouts";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { releaseClawbackRecovery } from "@/lib/payments/payouts/clawback-recovery";
import {
  PAYOUT_ALLOWED_FROM,
  transitionOrgPayout,
} from "@/lib/enterprise/transitions";
import { requireFreshSession } from "@/lib/auth/step-up";
import {
  lockOrgPayoutApprovals,
  recentOrgPayoutPaise,
} from "@/lib/payments/payouts/org-payout-approvals";
import { orgPayoutPlatformReview } from "@/lib/payments/payouts/payout-requirements";
import { ORG_PAYOUT_STATUS_LABEL } from "@/lib/labels/org-labels";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";

const PatchStatusSchema = z.enum(["APPROVED", "CANCELLED"]);

const PatchBodySchema = z
  .object({
    status: PatchStatusSchema.optional(),
    notes: z.string().max(2000).optional(),
    // #1851 decision 4 — the org slug, typed, when the only payout approver
    // approves their own batch.
    confirmSelfApproval: z.string().max(200).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "PATCH body must contain at least one field",
  });

const HELD_MESSAGE =
  "Familiarise is checking this payout, so it can't be cancelled until that is done.";

function refusal(message: string, httpStatus: number, code: string): Error {
  return Object.assign(new Error(message), { httpStatus, code });
}

/** The typed refusal thrown inside the transaction, as a response. */
function refusalResponse(err: unknown): NextResponse | null {
  if (!(err instanceof Error) || !("httpStatus" in err)) return null;
  const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
  const code =
    "code" in err && typeof err.code === "string" ? err.code : undefined;
  return NextResponse.json(
    { error: err.message, ...(code && { code }) },
    { status },
  );
}

/**
 * Throws unless `actor` may approve this batch; returns whether it is a
 * typed self-approval, which the audit row records.
 */
async function assertMayApprove(
  tx: Pick<Tx, "orgAuditLog" | "orgMembership">,
  input: {
    orgId: string;
    payoutId: string;
    actor: { id: string; role: OrgRole };
    orgSlug: string;
    confirmSelfApproval: string | undefined;
  },
): Promise<boolean> {
  if (!hasOrgPermission(input.actor, "payouts.approve")) {
    throw refusal(
      "Your role cannot approve payouts.",
      403,
      "PAYOUT_APPROVE_FORBIDDEN",
    );
  }
  const selfApproval = await classifySelfApproval(tx, {
    orgId: input.orgId,
    payoutId: input.payoutId,
    actorOrgMembershipId: input.actor.id,
  });
  if (selfApproval === "not-self") return false;
  if (selfApproval === "second-approver-required") {
    throw refusal(
      "You created this payout batch, so another Owner or Billing admin has to approve it.",
      403,
      "PAYOUT_SECOND_APPROVER_REQUIRED",
    );
  }
  if (input.confirmSelfApproval !== input.orgSlug) {
    throw refusal(
      "You are the only person who can approve payouts here. Type the organization's slug to approve your own batch.",
      409,
      "PAYOUT_SELF_APPROVAL_CONFIRM_REQUIRED",
    );
  }
  return true;
}

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; payoutId: string }>;
  },
) {
  const { orgId, payoutId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.read",
  });
  if (access.error) return access.error;

  const payout = await readOrgPayout(orgId, payoutId, access.member);
  if (!payout) {
    return NextResponse.json({ error: "Payout not found" }, { status: 404 });
  }
  return NextResponse.json(withAmountCurrency({ payout }));
}

export async function PATCH(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; payoutId: string }>;
  },
) {
  const { orgId, payoutId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "payouts.manage",
    requireActive: true,
  });
  if (access.error) return access.error;
  const stale = requireFreshSession(access.session);
  if (stale) return stale;

  const raw = await req.json().catch(() => null);
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    const updated = await prisma.$transaction(async (tx) => {
      if (body.status === "APPROVED") await lockOrgPayoutApprovals(tx, orgId);
      const current = await tx.organizationPayout.findFirst({
        where: { id: payoutId, organizationId: orgId },
      });
      if (!current) {
        throw Object.assign(new Error("Payout not found"), { httpStatus: 404 });
      }

      // Friendly refusal from the read; the CAS inside transitionOrgPayout is
      // what actually enforces the map, so a concurrent move still loses.
      if (
        body.status &&
        !PAYOUT_ALLOWED_FROM[body.status].includes(current.status)
      ) {
        throw refusal(
          `Cannot transition payout from ${current.status} to ${body.status} manually`,
          409,
          "PAYOUT_CHANGED",
        );
      }

      if (body.status === "APPROVED" && current.platformApprovalRequiredAt) {
        throw refusal(
          "This payout is already approved by your organisation and is waiting for Familiarise's co-approval.",
          409,
          "PAYOUT_AWAITING_PLATFORM_APPROVAL",
        );
      }

      if (body.status === "CANCELLED" && current.platformHeldAt) {
        throw refusal(HELD_MESSAGE, 409, "PAYOUT_HELD");
      }

      // #1851 decision 4 — the second pair of eyes.
      const selfApproved =
        body.status === "APPROVED" &&
        (await assertMayApprove(tx, {
          orgId,
          payoutId,
          actor: access.member,
          orgSlug: access.org.slug,
          confirmSelfApproval: body.confirmSelfApproval,
        }));

      const platformReview =
        body.status === "APPROVED"
          ? orgPayoutPlatformReview(
              current,
              await tx.organizationPayoutAccount.findUnique({
                where: { organizationId: orgId },
                select: { payoutsAllowedFromAt: true },
              }),
              await recentOrgPayoutPaise(tx, current),
            )
          : null;

      if (platformReview) {
        // Stays PENDING, so the payout run cannot claim it until an admin co-approves.
        const stamped = await tx.organizationPayout.updateMany({
          where: {
            id: payoutId,
            organizationId: orgId,
            status: "PENDING",
            platformApprovalRequiredAt: null,
          },
          data: {
            platformApprovalRequiredAt: new Date(),
            orgApprovedBy: access.session.user.id,
          },
        });
        if (stamped.count === 0) {
          throw refusal(
            "Another decision on this payout landed first — reload the list.",
            409,
            "PAYOUT_CHANGED",
          );
        }
        await tx.orgAuditLog.create({
          data: {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            category: "PAYOUT",
            action: AUDIT_ACTIONS.PAYOUT.PAYOUT_STATUS_OVERRIDDEN,
            description:
              "Payout approved by the organisation, awaiting platform co-approval",
            details: {
              payoutId,
              from: current.status,
              to: current.status,
              platformApprovalRequired: true,
              platformReview,
              notes: body.notes ?? null,
              ...(selfApproved && { selfApproved: true }),
            },
          },
        });
      } else if (body.status) {
        await transitionOrgPayout(tx, {
          where: {
            id: payoutId,
            organizationId: orgId,
            ...(body.status === "APPROVED"
              ? { platformApprovalRequiredAt: null }
              : { platformHeldAt: null }),
          },
          to: body.status,
          ...(body.status === "APPROVED" && {
            data: { orgApprovedBy: access.session.user.id },
          }),
          audit: {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            category: "PAYOUT",
            // #1584 P1-AU01 — a manual move is an override, not an initiation.
            action:
              body.status === "CANCELLED"
                ? AUDIT_ACTIONS.PAYOUT.PAYOUT_CANCELLED
                : AUDIT_ACTIONS.PAYOUT.PAYOUT_STATUS_OVERRIDDEN,
            description: `Payout status: ${ORG_PAYOUT_STATUS_LABEL[current.status]} → ${ORG_PAYOUT_STATUS_LABEL[body.status]}`,
            details: {
              payoutId,
              from: current.status,
              to: body.status,
              notes: body.notes ?? null,
              ...(selfApproved && { selfApproved: true }),
            },
          },
        });
      }

      // CANCELLED releases the payout's earnings back to READY so a later run
      // can pick them up. #1846 SM-B12 — only BATCHED rows: the release used
      // to match every earning on the payout, so one the refund cascade had
      // already moved to REFUNDED came back as READY and was paid out again.
      if (body.status === "CANCELLED") {
        await tx.organizationEarnings.updateMany({
          where: { orgPayoutId: payoutId, status: "BATCHED" },
          data: { status: "READY", orgPayoutId: null },
        });
        await releaseClawbackRecovery(tx, payoutId);
      }

      const next = await tx.organizationPayout.findUniqueOrThrow({
        where: { id: payoutId },
      });
      return next;
    });

    return NextResponse.json({ payout: withSettlementCurrency(updated) });
  } catch (err) {
    const refused = refusalResponse(err);
    if (refused) return refused;
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "organizations" } },
    );
    throw err;
  }
}
