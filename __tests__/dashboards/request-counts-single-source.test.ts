/**
 * @vitest-environment node
 */

// Invariant: the nav badge, Home's Needs-you strip and the personal NeedsYou
// context are one number, countRequestsToAnswer: real PENDING consultations and
// live PENDING mentorships (a trial never waits on the expert), never a checkout in flight.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: vi.fn(),
  isPrivileged: vi.fn(() => false),
  forbiddenResponse: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: { count: vi.fn() },
    mentorship: { count: vi.fn() },
    trial: { count: vi.fn() },
    orgMembership: { findMany: vi.fn() },
    rescheduleRequest: { findMany: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn() },
    appointment: { findMany: vi.fn() },
    appointmentDocument: { count: vi.fn() },
    collaborator: { count: vi.fn() },
    expertReview: { count: vi.fn() },
  },
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { GET as getInbox } from "@/app/api/bookings/inbox/route";
import { readExpertNeedsYou } from "@/lib/data/expert-needs-you";
import {
  BEING_MOVED,
  countOpenRequestsForCap,
  countRequestsToAnswer,
  getNeedsYouSummary,
} from "@/lib/data/needs-you";

import { matchesWhere } from "../fixtures/mem-db";

const m = prisma as unknown as Record<string, Record<string, Mock>>;

beforeEach(() => {
  vi.clearAllMocks();
  m.consultation.count.mockResolvedValue(2);
  m.mentorship.count.mockResolvedValue(3);
  m.trial.count.mockResolvedValue(1);
  m.orgMembership.findMany.mockResolvedValue([]);
  m.rescheduleRequest.findMany.mockResolvedValue([]);
  m.appointmentOccurrence.findMany.mockResolvedValue([]);
  m.appointment.findMany.mockResolvedValue([]);
  m.appointmentDocument.count.mockResolvedValue(0);
  m.collaborator.count.mockResolvedValue(0);
  m.expertReview.count.mockResolvedValue(0);
  (requireApiAuth as Mock).mockResolvedValue({
    session: {
      user: { id: "u-1", role: "EXPERT", expertProfileId: "cp-1" },
    },
  });
});

describe("one requests-to-answer number", () => {
  it("badge, Home strip and NeedsYou all answer countRequestsToAnswer", async () => {
    const count = await countRequestsToAnswer({ expertProfileId: "cp-1" });
    expect(count).toBe(5);

    const badge = await getInbox(
      new NextRequest(
        "http://localhost/api/bookings/inbox?expertProfileId=cp-1&countsOnly=1",
      ),
    );
    expect((await badge.json()).toAnswer).toBe(count);

    const home = await readExpertNeedsYou("cp-1");
    expect(home.requestsToAnswer).toBe(count);

    const summary = await getNeedsYouSummary("u-1", "cp-1");
    const personal = summary.contexts.find((c) => c.organizationId === null);
    // Trials count here too: NeedsYou once said 5 beside a badge of 6.
    expect(personal?.pendingRequests).toBe(count);
  });

  it("counts only invitations on live webinar and class plans, as the Collaborations page lists them", async () => {
    await readExpertNeedsYou("cp-1");
    expect(m.collaborator.count).toHaveBeenCalledWith({
      where: {
        expertProfileId: "cp-1",
        status: "PENDING",
        OR: [
          { collaboratorType: "WEBINAR", webinarPlan: { archivedAt: null } },
          { collaboratorType: "CLASS", classPlan: { archivedAt: null } },
        ],
      },
    });
  });

  it("every mentorship count reads live rows only", async () => {
    await getNeedsYouSummary("u-1", "cp-1");
    for (const [{ where }] of m.mentorship.count.mock.calls) {
      expect(where.deletedAt).toBeNull();
    }
  });

  it("counts each delivering org in that org's scope", async () => {
    m.orgMembership.findMany.mockResolvedValue([
      { organizationId: "org-1", organization: { name: "Acme" } },
    ]);
    const summary = await getNeedsYouSummary("u-1", "cp-1");
    expect(summary.contexts.map((c) => c.organizationId)).toEqual([
      null,
      "org-1",
    ]);
    expect(summary.total).toBe(10);
  });
});

/** The where-fragment a lapsed move restoring away from PENDING is excluded by. */
const LAPSED =
  /"originStatus":\{"in":\["APPROVED","APPROVED_PENDING_PAYMENT"\]\}/;

describe("a move past its deadline is not a request to answer", () => {
  it("both counts exclude it, with one statement each", async () => {
    await countRequestsToAnswer({ expertProfileId: "cp-1" });
    expect(m.consultation.count).toHaveBeenCalledTimes(1);
    expect(m.mentorship.count).toHaveBeenCalledTimes(1);
    for (const model of [m.consultation, m.mentorship]) {
      const [{ where }] = model.count.mock.calls[0];
      const shape = JSON.stringify(where);
      expect(shape).toMatch(LAPSED);
      expect(shape).toContain('"NOT":{"expiresAt":{"gt"');
    }
  });
});

it("Home's reschedule replies leave out a proposal past its deadline", async () => {
  const now = new Date("2026-11-15T12:00:00Z");
  await readExpertNeedsYou("cp-1", now);
  const [{ where }] = m.rescheduleRequest.findMany.mock.calls[0];
  expect(where).toMatchObject({
    status: "PENDING_REVIEW",
    initiatorRole: { in: ["LEARNER", "OPERATOR"] },
    expiresAt: { gt: now },
  });
  expect(m.rescheduleRequest.findMany).toHaveBeenCalledTimes(1);
});

it("Home's owed make-ups count a confirmed void's 14 days from its confirmation and leave out one still waiting for it", async () => {
  const now = new Date("2026-11-25T12:00:00Z");
  const voided = (id: string, outcomeConfirmedAt: Date | null) => ({
    id,
    appointmentId: `apt-${id}`,
    ordinal: 1,
    hostCancelledAt: null,
    voidedAt: new Date("2026-11-01T12:00:00Z"),
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt,
    appointment: { class: { classPlan: { title: "Python" } } },
  });
  m.appointmentOccurrence.findMany
    .mockResolvedValueOnce([
      voided("confirmed", new Date("2026-11-20T12:00:00Z")),
      voided("pending", null),
    ])
    .mockResolvedValueOnce([]);

  const home = await readExpertNeedsYou("cp-1", now);

  expect(home.owedMakeUps).toEqual([
    {
      appointmentId: "apt-confirmed",
      occurrenceId: "confirmed",
      title: "Python",
      deadline: "2026-12-04T12:00:00.000Z",
    },
  ]);
});

it("Home lists a missed webinar with the end of its 3 days, for this expert's own plans", async () => {
  const now = new Date("2026-12-22T12:00:00Z");
  m.appointmentOccurrence.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      {
        appointmentId: "apt-w",
        outcomeConfirmedAt: new Date("2026-12-20T12:00:00Z"),
        appointment: { webinar: { webinarPlan: { title: "Pitch clinic" } } },
      },
    ]);
  const home = await readExpertNeedsYou("cp-1", now);
  expect(home.missedWebinars).toEqual([
    {
      appointmentId: "apt-w",
      title: "Pitch clinic",
      deadline: "2026-12-23T12:00:00.000Z",
    },
  ]);
  const { where } = m.appointmentOccurrence.findMany.mock.calls[1][0];
  const webinarPlan = { expertProfileId: "cp-1", organizationId: null };
  const row = (daysAgo: number, webinar = {}) => ({
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: new Date(now.getTime() - daysAgo * 86_400_000),
    appointment: {
      webinarId: "w",
      occurrences: [],
      webinar: { status: "SCHEDULED", webinarPlan, ...webinar },
    },
  });
  expect(matchesWhere(row(2), where)).toBe(true);
  expect(matchesWhere(row(3), where)).toBe(false);
  expect(matchesWhere(row(2, { status: "CANCELLED" }), where)).toBe(false);
});

describe("countOpenRequestsForCap", () => {
  it("counts real submitted requests in every tenant, inside their hold; a trial is never one", async () => {
    const now = new Date("2026-10-27T12:00:00Z");
    const tx = {
      consultation: { count: vi.fn().mockResolvedValue(2) },
      mentorship: { count: vi.fn().mockResolvedValue(1) },
      trial: { count: vi.fn().mockResolvedValue(1) },
    };
    await expect(countOpenRequestsForCap("cp-1", tx, now)).resolves.toBe(3);

    const [{ where: consultation }] = tx.consultation.count.mock.calls[0];
    expect(consultation).toEqual({
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      consultationPlan: { expertProfileId: "cp-1" },
      requestedAt: { gte: new Date("2026-10-25T12:00:00Z") },
      NOT: { appointment: BEING_MOVED },
    });
    const [{ where: mentorship }] = tx.mentorship.count.mock.calls[0];
    expect(mentorship).toMatchObject({
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      deletedAt: null,
      requestedAt: { gte: new Date("2026-09-27T12:00:00Z") },
    });
    // The only appointment arm EXCLUDES a booking being moved (a NOT over a
    // to-one relation is true when there is no appointment), so an
    // unallocated request still counts in every tenant.
    expect(mentorship.NOT).toEqual({ appointment: BEING_MOVED });
    expect(JSON.stringify([consultation, mentorship])).not.toContain("payment");
    expect(tx.trial.count).not.toHaveBeenCalled();
    // The global client is never touched when a transaction is passed.
    expect(m.consultation.count).not.toHaveBeenCalled();
  });
});

it("Home lists an event below its minimum group, with the last moment to decide", async () => {
  m.appointment.findMany.mockResolvedValueOnce([
    {
      id: "apt-short",
      webinar: {
        minSeatsAskedFor: new Date("2026-12-26T12:00:00Z"),
        webinarPlan: { title: "Pitch clinic" },
      },
      class: null,
    },
  ]);
  const home = await readExpertNeedsYou(
    "cp-1",
    new Date("2026-12-22T12:00:00Z"),
  );
  expect(home.shortGroups).toEqual([
    {
      appointmentId: "apt-short",
      title: "Pitch clinic",
      deadline: "2026-12-23T12:00:00.000Z",
    },
  ]);
});
