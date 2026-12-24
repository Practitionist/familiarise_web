/** The back-office dispute door on real Postgres: its evidence pack and who it assigns a chargeback to. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { GET, PATCH } from "../../../app/api/admin/disputes/[disputeId]/route";
import prisma from "../../../lib/prisma";
import { seedCase, seedUser } from "../seed";
import { DISPUTED_PAISE, seedDisputedBooking } from "./harness-dispute";
import { signInAs } from "../harness-operator";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

const at = (disputeId: string) => ({
  params: Promise.resolve({ disputeId }),
});

const read = (disputeId: string) =>
  GET(new NextRequest("http://localhost/x"), at(disputeId));

const assign = (
  disputeId: string,
  assignedToUserId: string | null,
  expectedUpdatedAt: Date,
) =>
  PATCH(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({
        assignedToUserId,
        expectedUpdatedAt,
        reason: "database tier assignment",
      }),
    }),
    at(disputeId),
  );

// Copied field by field: the client's per-row inspect symbol never compares equal.
const stored = async (id: string) => {
  const { assignedToUserId, updatedAt, status, amountPaise } =
    await prisma.dispute.findUniqueOrThrow({ where: { id } });
  return { assignedToUserId, updatedAt, status, amountPaise };
};

const auditRows = (disputeId: string) =>
  prisma.opsActionLog.findMany({
    where: { targetKind: "Dispute", targetId: disputeId },
    select: { action: true, before: true, after: true },
  });

describe("admin dispute details", () => {
  it("builds the evidence pack from stored attendance and support cases, and keeps it and the email from staff", async () => {
    const d = await seedDisputedBooking();
    const meeting = await prisma.meeting.create({
      data: {
        streamCallId: `call_${randomUUID()}`,
        appointmentOccurrenceId: d.booking.occurrenceId,
        attendanceSettledAt: new Date(),
      },
    });
    // Two device stays of one person count once.
    for (const userId of [d.buyer.userId, d.buyer.userId, d.host.userId]) {
      await prisma.meetingPresence.create({
        data: {
          meetingId: meeting.id,
          appointmentOccurrenceId: d.booking.occurrenceId,
          userId,
          userSessionId: randomUUID(),
          joinedAt: new Date(),
        },
      });
    }
    const supportCase = await seedCase(d.buyer.userId, {
      appointmentId: d.booking.appointmentId,
    });

    await signInAs("ADMIN");
    const res = await read(d.disputeId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      amountPaise: DISPUTED_PAISE,
      payment: {
        id: d.paymentId,
        amountPaise: DISPUTED_PAISE,
        user: { email: `${d.buyer.userId}@db-tier.example.invalid` },
      },
      evidencePack: {
        occurrences: { total: 1, completedCount: 1 },
        attendance: { presentCount: 2, pendingSessions: 0 },
        supportHistory: {
          ticketCount: 1,
          openCount: 1,
          threads: [{ id: supportCase.id }],
        },
      },
    });

    await signInAs("STAFF");
    const redacted = await (await read(d.disputeId)).json();
    expect(redacted.evidencePack).toBeNull();
    expect(redacted.payment.user).not.toHaveProperty("email");
  });
});

describe("assigning a gateway chargeback", () => {
  it("records the owner and one audit row, and moves no money", async () => {
    const d = await seedDisputedBooking();
    const admin = await signInAs("ADMIN");
    const before = await stored(d.disputeId);

    const res = await assign(d.disputeId, admin, before.updatedAt);

    expect(res.status).toBe(200);
    expect(await stored(d.disputeId)).toMatchObject({
      assignedToUserId: admin,
      status: "NEEDS_RESPONSE",
      amountPaise: DISPUTED_PAISE,
    });
    expect(await auditRows(d.disputeId)).toEqual([
      {
        action: "dispute.assign",
        before: { assignedToUserId: null },
        after: { assignedToUserId: admin },
      },
    ]);
  });

  it("refuses staff as operator, staff as owner and a stale page, writing nothing", async () => {
    const d = await seedDisputedBooking();
    const before = await stored(d.disputeId);
    const staff = await signInAs("STAFF");
    expect((await assign(d.disputeId, staff, before.updatedAt)).status).toBe(
      403,
    );

    const admin = await signInAs("ADMIN");
    expect((await assign(d.disputeId, staff, before.updatedAt)).status).toBe(
      400,
    );
    const stale = new Date(before.updatedAt.getTime() - 1000);
    expect((await assign(d.disputeId, admin, stale)).status).toBe(409);

    expect(await stored(d.disputeId)).toEqual(before);
    expect(await auditRows(d.disputeId)).toEqual([]);
  });

  it("lets only one of two admins holding the same page take it", async () => {
    const d = await seedDisputedBooking();
    const other = (await seedUser("ADMIN")).userId;
    const admin = await signInAs("ADMIN");
    const { updatedAt } = await stored(d.disputeId);

    const responses = await Promise.all([
      assign(d.disputeId, admin, updatedAt),
      assign(d.disputeId, other, updatedAt),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = responses[0].status === 200 ? admin : other;
    expect((await stored(d.disputeId)).assignedToUserId).toBe(winner);
    expect(await auditRows(d.disputeId)).toHaveLength(1);
  });
});
