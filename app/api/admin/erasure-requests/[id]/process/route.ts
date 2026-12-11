/**
 * POST /api/admin/erasure-requests/[id]/process
 *
 * Admin executes the scrub. The route flips the request status to
 * IN_PROGRESS (visible to a watching dashboard), re-arms any dead-lettered
 * vendor step, invokes `scrubUser`, and completes the request only once no
 * outbox step is owed. A repeat call on an erased user retries the vendor
 * legs; while a step is owed the request stays IN_PROGRESS and callable.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import type { ErasureStatus } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  describeLiveBookings,
  erasureBookingBlock,
  ErasureBlockedByBookingsError,
  hasMoneyInFlight,
  moneyInFlightForUser,
  scrubUser,
  soleOwnerOrganizationsForUser,
  type ErasureBookingBlock,
} from "@/lib/compliance/erasure/scrub-user";
import {
  completeErasureRequestIfSettled,
  owedErasureSteps,
  rearmDeadLetteredVendorErasure,
} from "@/lib/compliance/erasure/request-completion";

/** A request still open to processing; COMPLETED and REJECTED are terminal. */
const OPEN_STATUSES: ErasureStatus[] = ["PENDING", "IN_PROGRESS"];

/** The 409 for a request another attempt or the sweep settled while this one ran. */
async function settledElsewhere(id: string): Promise<NextResponse> {
  const current = await prisma.erasureRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  return NextResponse.json(
    { error: `Request is already ${current?.status ?? "settled"}` },
    { status: 409 },
  );
}

/** The operator's 409 for a user who still hosts or holds a live booking: what is live, and what to do. */
function bookingBlockResponse(block: ErasureBookingBlock): NextResponse {
  if (block.kind === "hosted") {
    const { hosted } = block;
    return NextResponse.json(
      {
        error: `Erasure is blocked while this user still hosts live bookings (${hosted.details ?? `${hosted.total} open`}). Cancel each one through its cancel door, or wait for it to finish, then process this request again. Erasure never cancels a booking itself.`,
        code: "ERASURE_BLOCKED_ACTIVE_APPOINTMENTS",
        breakdown: hosted.breakdown,
      },
      { status: 409 },
    );
  }
  // A seat checkout has no cancel door: it ends when it is paid or its window passes.
  const seatOrderNote =
    block.held.openSeatOrders > 0
      ? " A seat awaiting payment clears on its own once its checkout is paid or its payment window passes."
      : "";
  return NextResponse.json(
    {
      error: `Erasure is blocked while this user still holds live bookings (${describeLiveBookings(block.held)}). Cancel each booking through its cancel door, and release a class or webinar seat from its roster, then process this request again.${seatOrderNote} Erasure never cancels a booking itself.`,
      code: "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
      counts: block.held,
    },
    { status: 409 },
  );
}

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;
  const { id } = await params;

  const request = await prisma.erasureRequest.findUnique({ where: { id } });
  if (!request) {
    return NextResponse.json({ error: "Request not found" }, { status: 404 });
  }
  if (request.status === "COMPLETED" || request.status === "REJECTED") {
    return NextResponse.json(
      { error: `Request is already ${request.status}` },
      { status: 409 },
    );
  }

  const { userId } = request;
  if (!userId) {
    return NextResponse.json(
      {
        error:
          "The account has already been removed. The retry sweep closes this request on its next run.",
      },
      { status: 409 },
    );
  }

  // #1598 P4-P0-05 — money still moving for this identity (payouts, unpaid
  // earnings, invoices on an org they solely own, contested disputes) has to
  // settle before the scrub; a typed 409 with the counts, never a scrub.
  const inFlight = await moneyInFlightForUser(prisma, userId);
  if (hasMoneyInFlight(inFlight)) {
    return NextResponse.json(
      {
        error:
          "Erasure is blocked while money is in flight for this user; settle the listed items first.",
        code: "ERASURE_BLOCKED_MONEY_IN_FLIGHT",
        counts: inFlight,
      },
      { status: 409 },
    );
  }

  const soleOwnedOrgs = await soleOwnerOrganizationsForUser(prisma, userId);
  if (soleOwnedOrgs.length > 0) {
    return NextResponse.json(
      {
        error:
          "Erasure is blocked while the user is the sole active owner of an organization. Transfer ownership or deactivate the organization first.",
        code: "ERASURE_BLOCKED_SOLE_ORG_OWNER",
        organizations: soleOwnedOrgs,
      },
      { status: 409 },
    );
  }

  // Erasure never cancels a booking: what the user still hosts or holds would
  // outlive an account that can no longer sign in, so the operator ends it first.
  const block = await erasureBookingBlock(prisma, userId);
  if (block) return bookingBlockResponse(block);

  // Move PENDING → IN_PROGRESS so a second admin clicking the same
  // button doesn't double-execute. The partial-unique index allows
  // both PENDING and IN_PROGRESS to count as "open"; the explicit
  // status flip is just for dashboard visibility.
  const started = await prisma.erasureRequest.updateMany({
    where: { id, status: { in: OPEN_STATUSES } },
    data: { status: "IN_PROGRESS", processedByAdminId: auth.session.user.id },
  });
  if (started.count === 0) return settledElsewhere(id);
  // Reprocessing is the operator's retry: a step the sweep gave up on is queued again.
  await rearmDeadLetteredVendorErasure(prisma, id);

  try {
    const result = await scrubUser(prisma, userId);
    if (result.vendorFailures.length > 0) {
      // Another attempt may have completed the request while this one ran.
      const stillOpen = await prisma.erasureRequest.updateMany({
        where: { id, status: { in: OPEN_STATUSES } },
        data: {
          status: "IN_PROGRESS",
          notes: `PII scrubbed (pseudonymousId=${result.pseudonymousId.slice(0, 12)}…); vendor erasure pending retry: ${result.vendorFailures.join("; ")}`,
        },
      });
      if (stillOpen.count === 0) return settledElsewhere(id);
      return NextResponse.json(
        {
          ok: true,
          status: "IN_PROGRESS",
          affectedOrganizationIds: result.affectedOrganizationIds,
          pseudonymousId: result.pseudonymousId,
          vendorFailures: result.vendorFailures,
          owedSteps: await owedErasureSteps(prisma, id),
        },
        { status: 202 },
      );
    }

    const completed = await completeErasureRequestIfSettled(
      prisma,
      id,
      new Date(),
      result.scrubbed
        ? `Scrubbed across ${result.affectedOrganizationIds.length} org(s); pseudonymousId=${result.pseudonymousId.slice(0, 12)}…`
        : `User was already erased (idempotent); pseudonymousId=${result.pseudonymousId.slice(0, 12)}…`,
    );
    if (!completed) {
      const owedSteps = await owedErasureSteps(prisma, id);
      const stillOpen = await prisma.erasureRequest.updateMany({
        where: { id, status: "IN_PROGRESS" },
        data: {
          notes: `PII scrubbed (pseudonymousId=${result.pseudonymousId.slice(0, 12)}…); erasure steps still owed, re-driven by the retry sweep: ${owedSteps.join(", ")}`,
        },
      });
      if (stillOpen.count === 0) return settledElsewhere(id);
      return NextResponse.json(
        {
          ok: true,
          status: "IN_PROGRESS",
          affectedOrganizationIds: result.affectedOrganizationIds,
          pseudonymousId: result.pseudonymousId,
          owedSteps,
        },
        { status: 202 },
      );
    }
    return NextResponse.json({
      ok: true,
      affectedOrganizationIds: result.affectedOrganizationIds,
      pseudonymousId: result.pseudonymousId,
    });
  } catch (err) {
    // A booking landed after the check above: the scrub rolled back whole.
    if (err instanceof ErasureBlockedByBookingsError) {
      await prisma.erasureRequest.updateMany({
        where: { id, status: "IN_PROGRESS" },
        data: { status: "PENDING" },
      });
      return bookingBlockResponse(err.block);
    }
    // Back to PENDING only while nothing is scrubbed: the retry sweep completes a scrubbed
    // request, and only from IN_PROGRESS. `notes` shows the admin what blew up either way.
    const notes = err instanceof Error ? err.message : String(err);
    const returned = await prisma.erasureRequest.updateMany({
      where: { id, status: "IN_PROGRESS", user: { erasedAt: null } },
      data: { status: "PENDING", notes },
    });
    if (returned.count === 0) {
      await prisma.erasureRequest.updateMany({
        where: { id, status: "IN_PROGRESS" },
        data: { notes },
      });
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "admin" } },
    );
    return NextResponse.json(
      {
        error:
          returned.count > 0
            ? "Erasure failed; request returned to PENDING"
            : "Erasure did not finish; the request stays open for the retry sweep",
        details: notes,
      },
      { status: 500 },
    );
  }
}
