/**
 * @vitest-environment node
 */

/**
 * #1775 PR-B — the lapse core and the consultant's Withdraw approval.
 *
 * `lapseApprovedRequest` is the per-row body of the 7-day pay-link sweep,
 * called by the sweep and by the withdraw routes. Both race orders are
 * pinned here: a capture that wins first has already moved the request, so
 * the CAS matches zero rows and nothing else is written (the route answers
 * 409); a withdraw that wins first leaves an EXPIRED Payment tombstone, so
 * a late capture takes the handler's `captured_after_release` refund arm —
 * that refund itself is pinned in `__tests__/payments/capture-amount-parity.test.ts`
 * ("claims an EXPIRED payment as SUCCEEDED by CAS and refunds through the
 * front door") and is not duplicated here.
 *
 * The REQUEST row is the one thing the two callers do not agree on, and this
 * file must not blur them: the sweeps pass `PAYMENT_LAPSED` and land on
 * EXPIRED, the consultant's Withdraw passes `WITHDRAWN_BY_CONSULTANT` and
 * lands on CANCELLED. The Payment tombstone is EXPIRED either way — that is a
 * Razorpay order fact, not a request-status word. The two-terminal-word
 * invariant itself is pinned in `__tests__/booking/withdraw-approval-terminal-status.test.ts`
 * (with the CANCELLABLE_FROM proof); what is pinned here is that this shared
 * body still carries the guards on both edges and that the routes answer the
 * word they wrote.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "./setup.vt";
import {
  C_ID,
  consultationRow,
  mockLockCalls,
  mockLockRenewals,
  mockNotifyExpired,
  mockSession as session,
  resetWithdrawWorld,
} from "../fixtures/withdraw-approval-world.vt";

import prisma from "../../lib/prisma";
import { lapseApprovedRequest } from "../../lib/booking/lapse-approved-request";
import { POST as withdrawConsultation } from "../../app/api/bookings/consultations/[consultationId]/withdraw-approval/route";
import { NextRequest } from "next/server";

const db = prisma as unknown as Record<string, Record<string, Mock> & Mock>;
const post = <P extends Record<string, string>>(
  handler: (req: NextRequest, ctx: { params: Promise<P> }) => Promise<Response>,
  params: P,
) =>
  handler(new NextRequest("http://localhost/x", { method: "POST" }), {
    params: Promise.resolve(params),
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetWithdrawWorld(db.appointment.findFirst);
});

describe("lapseApprovedRequest (B-1)", () => {
  it("a lost CAS is { moved: 0 } with no Payment or occurrence write", async () => {
    db.consultation.updateMany.mockResolvedValue({ count: 0 });
    const out = await lapseApprovedRequest(prisma, {
      kind: "consultation",
      id: "c-1",
      reason: "PAYMENT_LAPSED",
      actorUserId: null,
    });
    expect(out).toEqual({ moved: 0, appointmentId: null });
    expect(db.payment.findMany).not.toHaveBeenCalled();
    expect(db.appointmentOccurrence.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it("the sweeps' reason still lands on EXPIRED, the word doctrine rule 6 reserves for a lapsed window", async () => {
    // The other caller of this body. If threading the terminal word ever drops
    // the sweep back onto CANCELLED (or hardcodes either word), this fails.
    db.consultation.updateMany.mockResolvedValue({ count: 1 });
    const out = await lapseApprovedRequest(prisma, {
      kind: "consultation",
      id: "c-1",
      reason: "PAYMENT_LAPSED",
      actorUserId: null,
    });
    expect(out).toEqual({ moved: 1, appointmentId: "a-1" });
    expect(db.consultation.updateMany.mock.calls[0][0].data.status).toBe(
      "EXPIRED",
    );
  });

  it("a won CAS carries the money predicate in the WHERE, then tombstones the open order and releases the holds", async () => {
    db.mentorship.updateMany.mockResolvedValue({ count: 1 });
    const out = await lapseApprovedRequest(prisma, {
      kind: "subscription",
      id: "s-1",
      reason: "WITHDRAWN_BY_CONSULTANT",
      actorUserId: "u-consultant",
    });
    expect(out).toEqual({ moved: 1, appointmentId: "a-1" });
    const where = db.mentorship.updateMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["APPROVED_PENDING_PAYMENT"] });
    expect(JSON.stringify(where)).toContain('"paymentStatus":"SUCCEEDED"');
    // A deliberate withdrawal is CANCELLED on the REQUEST row. The Payment
    // tombstone below is still EXPIRED — an order a party let go of, whatever
    // the request is now called.
    expect(db.mentorship.updateMany.mock.calls[0][0].data.status).toBe(
      "CANCELLED",
    );
    expect(db.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { appointmentId: "a-1", paymentStatus: "PENDING" },
      }),
    );
    expect(
      db.appointmentOccurrence.updateManyAndReturn.mock.calls[0][0].where,
    ).toMatchObject({ appointmentId: "a-1", isTentative: true });
  });
});

describe("POST …/withdraw-approval (B-2)", () => {
  it("capture-then-withdraw: the request already moved → 409, Payment untouched", async () => {
    db.consultation.findUnique.mockResolvedValue(consultationRow("APPROVED"));
    db.consultation.updateMany.mockResolvedValue({ count: 0 });
    const res = await post(withdrawConsultation, { consultationId: C_ID });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REQUEST_CHANGED_ELSEWHERE",
    });
    expect(db.payment.findMany).not.toHaveBeenCalled();
    expect(mockNotifyExpired).not.toHaveBeenCalled();
  });

  it("withdraw-then-capture: the request is CANCELLED and its open order EXPIRED under the appointment lock, the consultee is told", async () => {
    db.consultation.findUnique.mockResolvedValue(
      consultationRow("APPROVED_PENDING_PAYMENT"),
    );
    db.consultation.updateMany.mockResolvedValue({ count: 1 });
    const res = await post(withdrawConsultation, { consultationId: C_ID });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The route answers the word it wrote, not the word the sweeps use.
    expect(await res.json()).toEqual({ status: "CANCELLED" });
    expect(mockLockCalls).toEqual(["a-1"]);
    // #1319 — one renewal per attempt, with the grant the lock handed over.
    expect(mockLockRenewals).toEqual([{ key: "appointment-lock:a-1" }]);
    expect(db.consultation.updateMany.mock.calls[0][0].data.status).toBe(
      "CANCELLED",
    );
    // The tombstone a late capture lands on: the handler's EXPIRED→SUCCEEDED
    // claim + front-door refund (capture-amount-parity.test.ts). This is the
    // Payment row, so it is EXPIRED on BOTH paths — the EXPIRED→SUCCEEDED
    // claim is exactly why the withdraw leaves one.
    expect(db.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { appointmentId: "a-1", paymentStatus: "PENDING" },
      }),
    );
    expect(mockNotifyExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: "a-1",
        consulteeUserId: "u-buyer",
        appointmentType: "CONSULTATION",
      }),
    );
  });

  it("the consultee cannot withdraw the consultant's approval → 403, no writes", async () => {
    session.user = {
      id: "u-buyer",
      role: "LEARNER",
      expertProfileId: null,
      learnerProfileId: "cee-1",
    };
    db.consultation.findUnique.mockResolvedValue(
      consultationRow("APPROVED_PENDING_PAYMENT"),
    );
    const res = await post(withdrawConsultation, { consultationId: C_ID });
    expect(res.status).toBe(403);
    expect(db.consultation.updateMany).not.toHaveBeenCalled();
    expect(mockLockCalls).toEqual([]);
  });

  describe("the expert named on an organisation's plan", () => {
    beforeEach(() => {
      db.consultation.findUnique.mockResolvedValue(
        consultationRow("APPROVED_PENDING_PAYMENT", "org-1"),
      );
      db.consultation.updateMany.mockResolvedValue({ count: 1 });
    });

    it("cannot withdraw the approval once no longer its active expert → 403, no writes", async () => {
      db.orgMembership.count.mockResolvedValue(0);
      const res = await post(withdrawConsultation, { consultationId: C_ID });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect(db.consultation.updateMany).not.toHaveBeenCalled();
      expect(mockLockCalls).toEqual([]);
    });

    it("withdraws while its active expert, on one membership read", async () => {
      db.orgMembership.count.mockResolvedValue(1);
      const res = await post(withdrawConsultation, { consultationId: C_ID });
      expect(res.status).toBe(200);
      expect(db.orgMembership.count).toHaveBeenCalledTimes(1);
      expect(db.orgMembership.count).toHaveBeenCalledWith({
        where: {
          organizationId: "org-1",
          expertProfileId: "cp-1",
          status: "ACTIVE",
          persona: "EXPERT",
        },
      });
    });
  });
});
