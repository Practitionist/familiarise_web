/**
 * POST /api/admin/erasure-requests/[id]/process
 *
 * Admin executes the scrub: with a reason, a fresh sign-in and the typed word.
 * The door flips the request to IN_PROGRESS (visible to a watching dashboard),
 * re-arms any dead-lettered vendor step, invokes `scrubUser`, and completes the
 * request only once no outbox step is owed. A repeat call on an erased user
 * retries the vendor legs; while a step is owed the request stays IN_PROGRESS
 * and callable.
 *
 * The erasure spans several transactions and vendor calls, so its audit row is
 * written before the first step and settled after the last. The row names the
 * request and the account id, and nothing else of the person.
 */

import * as Sentry from "@sentry/nextjs";
import prisma from "@/lib/prisma";
import {
  withOpsAction,
  type OpsDoorResult,
} from "@/lib/backoffice/ops-action-log";
import { LastAdminError } from "@/lib/auth/operator-role";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { isId } from "@/schemas/common/id";
import {
  describeLiveBookings,
  erasureBookingBlock,
  ErasureBlockedByBookingsError,
  ErasureBlockedBySoleOwnerError,
  hasMoneyInFlight,
  moneyInFlightForUser,
  scrubUser,
  soleOwnerOrganizationsForUser,
  type SoleOwnerOrganization,
  type ErasureBookingBlock,
} from "@/lib/compliance/erasure/scrub-user";
import { assertStaffRequestMayStart } from "@/lib/compliance/erasure/second-check";
import {
  AGREED_ERASURE_WHERE,
  completeErasureRequestIfSettled,
  ErasureRequestClosedError,
  OPEN_ERASURE_STATUSES as OPEN_STATUSES,
  owedErasureSteps,
  rearmDeadLetteredVendorErasure,
  returnUnscrubbedRequest,
} from "@/lib/compliance/erasure/request-completion";

const closedRefusal = (status: string) =>
  new OpsRefusal("ERASURE_REQUEST_CLOSED", `Request is already ${status}`);

/** The 409 for a request another attempt or the sweep settled while this one ran. */
async function settledElsewhere(id: string): Promise<OpsRefusal> {
  const current = await prisma.erasureRequest.findUnique({
    where: { id },
    select: { status: true },
  });
  return closedRefusal(current?.status ?? "settled");
}

/** The operator's 409 for a user who still hosts or holds a live booking: what is live, and what to do. */
function bookingBlockRefusal(block: ErasureBookingBlock): OpsRefusal {
  if (block.kind === "hosted") {
    const { hosted } = block;
    return new OpsRefusal(
      "ERASURE_BLOCKED_ACTIVE_APPOINTMENTS",
      `Erasure is blocked while this user still hosts live bookings (${hosted.details ?? `${hosted.total} open`}). Cancel each one through its cancel door, or wait for it to finish, then process this request again. Erasure never cancels a booking itself.`,
      409,
      { breakdown: hosted.breakdown },
    );
  }
  // A seat checkout has no cancel door: it ends when it is paid or its window passes.
  const seatOrderNote =
    block.held.openSeatOrders > 0
      ? " A seat awaiting payment clears on its own once its checkout is paid or its payment window passes."
      : "";
  return new OpsRefusal(
    "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
    `Erasure is blocked while this user still holds live bookings (${describeLiveBookings(block.held)}). Cancel each booking through its cancel door, and release a class or webinar seat from its roster, then process this request again.${seatOrderNote} Erasure never cancels a booking itself.`,
    409,
    { counts: block.held },
  );
}

/** The operator's 409 for the only active owner of an organisation. */
const soleOwnerRefusal = (organizations: SoleOwnerOrganization[]) =>
  new OpsRefusal(
    "ERASURE_BLOCKED_SOLE_ORG_OWNER",
    "Erasure is blocked while the user is the sole active owner of an organization. Transfer ownership or deactivate the organization first.",
    409,
    { organizations },
  );

/** The account an open request is about; a missing or closed request, or one whose account is gone, is refused. */
async function openRequest(
  id: string,
): Promise<{ userId: string; agreed: boolean }> {
  const request = isId(id)
    ? await prisma.erasureRequest.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          userId: true,
          processAfter: true,
          openedByCleanUp: true,
          needsSecondCheck: true,
          secondCheckedAt: true,
        },
      })
    : null;
  if (!request) {
    throw new OpsRefusal("NOT_FOUND", "Request not found", 404);
  }
  if (!OPEN_STATUSES.includes(request.status)) {
    throw closedRefusal(request.status);
  }
  if (!request.userId) {
    throw new OpsRefusal(
      "ERASURE_ACCOUNT_REMOVED",
      "The account has already been removed. The retry sweep closes this request on its next run.",
    );
  }
  // Once started, whoever opened it, an admin may retry the steps still owed.
  const { userId } = request;
  if (request.status !== "PENDING") return { userId, agreed: false };
  if (request.openedByCleanUp) {
    throw new OpsRefusal(
      "ERASURE_BY_CLEAN_UP",
      "The daily clean-up opened this request for an unused account. It checks the account again and erases it by itself.",
    );
  }
  const agreed =
    !!request.processAfter &&
    (await assertStaffRequestMayStart({ ...request, userId }));
  return { userId, agreed };
}

/** Money still moving, an organisation left without an owner, or a live booking each refuse the scrub. */
async function assertErasable(userId: string): Promise<void> {
  // Money still moving for this identity (payouts, unpaid earnings, invoices on
  // an org they solely own, contested disputes) has to settle before the scrub.
  const inFlight = await moneyInFlightForUser(prisma, userId);
  if (hasMoneyInFlight(inFlight)) {
    throw new OpsRefusal(
      "ERASURE_BLOCKED_MONEY_IN_FLIGHT",
      "Erasure is blocked while money is in flight for this user; settle the listed items first.",
      409,
      { counts: inFlight },
    );
  }

  const soleOwnedOrgs = await soleOwnerOrganizationsForUser(prisma, userId);
  if (soleOwnedOrgs.length > 0) throw soleOwnerRefusal(soleOwnedOrgs);

  // Erasure never cancels a booking: what the user still hosts or holds would
  // outlive an account that can no longer sign in, so the operator ends it first.
  const block = await erasureBookingBlock(prisma, userId);
  if (block) throw bookingBlockRefusal(block);
}

/** Scrubs the person and settles the request as far as the vendors allow; returns what the operator is told. */
async function eraseClaimed(
  id: string,
  userId: string,
): Promise<{ status: 200 | 202; response: Record<string, unknown> }> {
  // Reprocessing is the operator's retry: a step the sweep gave up on is queued again.
  await rearmDeadLetteredVendorErasure(prisma, id);
  const result = await scrubUser(prisma, userId, { requestId: id });
  const { affectedOrganizationIds, pseudonymousId } = result;
  const pseudonym = `pseudonymousId=${pseudonymousId.slice(0, 12)}…`;
  if (result.vendorFailures.length > 0) {
    // Another attempt may have completed the request while this one ran.
    const stillOpen = await prisma.erasureRequest.updateMany({
      where: { id, status: { in: OPEN_STATUSES } },
      data: {
        status: "IN_PROGRESS",
        notes: `PII scrubbed (${pseudonym}); vendor erasure pending retry: ${result.vendorFailures.join("; ")}`,
      },
    });
    if (stillOpen.count === 0) throw await settledElsewhere(id);
    return {
      status: 202,
      response: {
        ok: true,
        status: "IN_PROGRESS",
        affectedOrganizationIds,
        pseudonymousId,
        vendorFailures: result.vendorFailures,
        owedSteps: await owedErasureSteps(prisma, id),
      },
    };
  }

  const completed = await completeErasureRequestIfSettled(
    prisma,
    id,
    new Date(),
    result.scrubbed
      ? `Scrubbed across ${affectedOrganizationIds.length} org(s); ${pseudonym}`
      : `User was already erased (idempotent); ${pseudonym}`,
  );
  if (!completed) {
    const owedSteps = await owedErasureSteps(prisma, id);
    const stillOpen = await prisma.erasureRequest.updateMany({
      where: { id, status: "IN_PROGRESS" },
      data: {
        notes: `PII scrubbed (${pseudonym}); erasure steps still owed, re-driven by the retry sweep: ${owedSteps.join(", ")}`,
      },
    });
    if (stillOpen.count === 0) throw await settledElsewhere(id);
    return {
      status: 202,
      response: {
        ok: true,
        status: "IN_PROGRESS",
        affectedOrganizationIds,
        pseudonymousId,
        owedSteps,
      },
    };
  }
  return {
    status: 200,
    response: { ok: true, affectedOrganizationIds, pseudonymousId },
  };
}

/** The refusal a run that stopped part way answers, once its request is back where the next attempt expects it. */
async function erasureStopped(
  err: unknown,
  { id, userId }: { id: string; userId: string },
): Promise<OpsRefusal> {
  if (err instanceof OpsRefusal) return err;
  // A booking landed after the check above: the scrub rolled back whole.
  if (err instanceof ErasureBlockedByBookingsError) {
    await returnUnscrubbedRequest(prisma, { id, userId });
    return bookingBlockRefusal(err.block);
  }
  // A co-owner left after the check above: the scrub rolled back whole.
  if (err instanceof ErasureBlockedBySoleOwnerError) {
    await returnUnscrubbedRequest(prisma, { id, userId });
    return soleOwnerRefusal(err.organizations);
  }
  // Not refused for good: the request waits for another admin.
  if (err instanceof LastAdminError) {
    await returnUnscrubbedRequest(prisma, { id, userId });
    return new OpsRefusal(
      "LAST_ADMIN",
      "This is the only admin who can sign in, so the account can’t be erased yet. Make someone else an admin on the Team page first. The request stays open.",
      409,
    );
  }
  // Closed meanwhile: the scrub rolled back whole.
  if (err instanceof ErasureRequestClosedError) return settledElsewhere(id);
  // Back to PENDING only while nothing is scrubbed: the retry sweep completes a scrubbed
  // request, and only from IN_PROGRESS. `notes` shows the admin what blew up either way.
  const notes = err instanceof Error ? err.message : String(err);
  const returned = await returnUnscrubbedRequest(prisma, { id, userId }, notes);
  if (!returned) {
    await prisma.erasureRequest.updateMany({
      where: { id, status: "IN_PROGRESS" },
      data: { notes },
    });
  }
  Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
    tags: { subsystem: "admin" },
  });
  return new OpsRefusal(
    returned ? "ERASURE_FAILED" : "ERASURE_UNFINISHED",
    returned
      ? "Erasure failed; request returned to PENDING"
      : "Erasure did not finish; the request stays open for the retry sweep",
    500,
    { details: notes },
  );
}

export const POST = withOpsAction(
  "compliance.manage",
  "erasure.process",
  requiredConfirmShape(TYPED_CONFIRM_WORDS.erase),
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "ErasureRequest", id: params.id }),
    run: async ({ actor, params }, recordIntent): Promise<OpsDoorResult> => {
      const { id } = params;
      const { userId, agreed } = await openRequest(id);
      await assertErasable(userId);
      // No step runs unless the row that names the operator is written.
      await recordIntent({ accountId: userId });

      // Claimed under its open status, so a second admin on the same button does not run it twice.
      const started = await prisma.erasureRequest.updateMany({
        where: {
          id,
          status: { in: OPEN_STATUSES },
          ...AGREED_ERASURE_WHERE,
          ...(agreed ? { secondCheckedAt: { not: null } } : {}),
        },
        data: { status: "IN_PROGRESS", processedByAdminId: actor.userId },
      });
      if (started.count === 0) throw await settledElsewhere(id);

      const done = await eraseClaimed(id, userId).catch(
        async (err: unknown) => {
          throw await erasureStopped(err, { id, userId });
        },
      );
      return {
        ...done,
        target: { kind: "ErasureRequest", id },
        after: {
          accountId: userId,
          requestStatus: done.status === 200 ? "COMPLETED" : "IN_PROGRESS",
        },
      };
    },
  },
  { stepUp: true },
);
