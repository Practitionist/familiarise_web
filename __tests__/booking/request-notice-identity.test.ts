/**
 * @vitest-environment node
 */

/**
 * A new request's bell is keyed to its request: a retry that stages the same
 * request again maps to the same outbox row, and another request does not. The
 * operators of the organisation that will pay get their own copy.
 */
import { expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  orgMembership: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: db }));
const noEmail = vi.hoisted(() => ({
  emailType: "NEW_BOOKING_REQUEST",
  entityRef: "pending",
  messages: [],
  skipped: 0,
  failed: 0,
}));
vi.mock("@/lib/email/senders/booking", () => ({
  prepareNewBookingRequestEmail: async () => noEmail,
}));

import {
  prepareNewRequestNotices,
  stageNewRequestNotices,
} from "@/lib/booking/request-notices";
import type { Tx } from "@/lib/prisma";
import { stagedBellTransactionIds } from "../fixtures/staged-bell-ids";

const stagedTransactionIds = (requestId: string) =>
  stagedBellTransactionIds(
    (tx, prepared) =>
      stageNewRequestNotices(tx, requestId, { ...prepared, operatorBells: [] }),
    {
      workflowId: "new-booking-request",
      kind: "SINGLE",
      recipients: ["user-expert"],
      payload: { planTitle: "Plan", requestedDateTime: "Sat, 6 Sep 2026" },
    },
    "NEW_BOOKING_REQUEST",
  );

it("keys the bell to the request: a repeat stages the same row, another request its own", async () => {
  const first = await stagedTransactionIds("req-1");
  expect(await stagedTransactionIds("req-1")).toEqual(first);
  expect(await stagedTransactionIds("req-2")).not.toEqual(first);
});

/** Who each staged bell of a request reaches, with what it opens. */
async function bellsFor(organizationId: string | null) {
  db.user.findMany.mockImplementation(
    async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, email: `${id}@x.test`, timezone: null })),
  );
  const rows: { recipients: string[]; payload: Record<string, unknown> }[] = [];
  const createManyAndReturn = vi.fn(async (args: { data: typeof rows }) => {
    rows.push(...args.data);
    return [];
  });
  const prepared = await prepareNewRequestNotices({
    expertUserId: "expert",
    learnerUserId: "learner",
    expertName: "Hannah",
    learnerName: "Priya",
    planTitle: "Career talk",
    organizationId,
    startsAt: new Date("2027-01-11T04:30:00Z"),
    respondBy: new Date("2027-01-10T04:30:00Z"),
    reviewUrl: "https://app.test/requests",
  });
  await stageNewRequestNotices(
    {
      notificationOutbox: { createManyAndReturn },
      emailOutbox: { createManyAndReturn: vi.fn(async () => []) },
    } as unknown as Tx,
    "req-1",
    prepared,
  );
  return rows.map(({ recipients, payload }) => [
    recipients[0],
    payload.requestId ?? null,
    payload.dashboardUrl,
  ]);
}

it("tells each operator of the organisation that will pay, and opens its own list", async () => {
  db.orgMembership.findMany.mockResolvedValue([
    { userId: "manager" },
    { userId: "owner" },
  ]);
  const list = expect.stringContaining(
    "/dashboard/organization/org-1/appointments?tab=unscheduled",
  );
  expect(await bellsFor("org-1")).toEqual([
    ["expert", "req-1", "https://app.test/requests"],
    ["manager", null, list],
    ["owner", null, list],
  ]);
  // Someone who is also the expert or the learner is never told twice.
  expect(db.orgMembership.findMany.mock.calls[0][0].where).toMatchObject({
    organization: { status: "ACTIVE", deletedAt: null },
    status: "ACTIVE",
    userId: { notIn: ["expert", "learner"] },
  });
});

it("tells only the expert when no organisation pays", async () => {
  db.orgMembership.findMany.mockClear();
  expect(await bellsFor(null)).toHaveLength(1);
  expect(db.orgMembership.findMany).not.toHaveBeenCalled();
});
