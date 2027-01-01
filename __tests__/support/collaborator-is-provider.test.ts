/**
 * @vitest-environment node
 */

/**
 * `isProvider` is the host identity reports are judged by (`sessionHostUserIds`):
 * the plan's owner, every ACCEPTED collaborator, and a paid trial's expert. The
 * report itself follows the ended session the page names.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    recording: { findFirst: vi.fn(async () => null) },
    orgMembership: { findFirst: vi.fn(async () => null) },
    // #1852 — the support context reads the caller's seat org on a webinar.
    appointmentParticipant: { findUnique: vi.fn(async () => null) },
  },
}));

import prisma from "@/lib/prisma";
import { POLICY_TERMS_INCLUDE } from "@/lib/payments/operations/cancellation-policy-store";
import { buildSupportContext } from "@/lib/support/context";
import { flowsForContext } from "@/lib/support/flows";

const mockPrisma = prisma as unknown as {
  appointment: { findUnique: Mock };
  user: { findUnique: Mock };
};

const PAST_START = new Date(Date.now() - 3 * 3_600_000);
const PAST_END = new Date(PAST_START.getTime() + 60 * 60_000);

beforeEach(() => {
  mockPrisma.appointment.findUnique.mockResolvedValue({
    id: "appt1",
    appointmentType: "WEBINAR",
    organizationId: null,
    cancellationPolicy: null,
    occurrences: [
      {
        id: "slot-a",
        startsAt: PAST_START,
        endsAt: PAST_END,
        isTentative: false,
        completionStatus: "COMPLETED",
      },
    ],
    payments: [],
    // The caller's own live learner seat; none unless a case seats them.
    participants: [],
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: {
      webinarPlan: {
        title: "W",
        expertProfile: { userId: "u-owner" },
        collaborators: [
          {
            status: "ACCEPTED",
            acceptedAt: new Date(PAST_START.getTime() - 86_400_000),
            endedAt: null,
            expertProfile: { userId: "u-cohost", deletedAt: null },
          },
          // On the team for the ended session, removed an hour after it.
          {
            status: "REMOVED",
            acceptedAt: new Date(PAST_START.getTime() - 86_400_000),
            endedAt: new Date(PAST_END.getTime() + 3_600_000),
            expertProfile: { userId: "u-cohost-then", deletedAt: null },
          },
          // Joined the team an hour after the ended session.
          {
            status: "ACCEPTED",
            acceptedAt: new Date(PAST_END.getTime() + 3_600_000),
            endedAt: null,
            expertProfile: { userId: "u-cohost-later", deletedAt: null },
          },
        ],
      },
    },
    class: null,
  });
});

it("treats an ACCEPTED collaborator as a provider and withholds the attendee NO_SHOW flow", async () => {
  const ctx = await buildSupportContext("t1", "appt1", "u-cohost", "NO_SHOW");
  expect(ctx?.isProvider).toBe(true);

  const noShow = flowsForContext(ctx!).filter((f) => f.category === "NO_SHOW");
  expect(noShow.map((f) => f.title)).toEqual(["The participant didn't join"]);
});

it("a report on an ended session is the host's from whoever hosted it then, and today's team decides everything else", async () => {
  const isProvider = async (userId: string, category: string) =>
    (await buildSupportContext("t1", "appt1", userId, category))?.isProvider;

  // The report follows the session's own hosts, as the verdict's judgement does.
  expect(await isProvider("u-cohost-then", "NO_SHOW")).toBe(true);
  expect(await isProvider("u-cohost-later", "NO_SHOW")).toBe(false);
  // A forward-looking intent is about today's team.
  expect(await isProvider("u-cohost-then", "RESCHEDULE")).toBe(false);
  expect(await isProvider("u-cohost-later", "RESCHEDULE")).toBe(true);
});

it("the page of an ended session offers each user the no-show report its turn will run: by the hosts that session had", async () => {
  const offered = async (userId: string, category?: string) =>
    flowsForContext(
      (await buildSupportContext("t1", "appt1", userId, category, "slot-a"))!,
    ).map((f) => f.title);
  const noShow = (titles: string[]) =>
    titles.filter((t) => t.endsWith("didn't join"));

  for (const [userId, title] of [
    ["u-cohost-then", "The participant didn't join"],
    ["u-cohost-later", "The expert didn't join"],
  ]) {
    // The list the page reads, and the context the report's turn is judged in.
    expect(noShow(await offered(userId))).toEqual([title]);
    expect(noShow(await offered(userId, "NO_SHOW"))).toEqual([title]);
  }
  // A forward-looking intent on the same page still follows today's team.
  expect(await offered("u-cohost-then")).toContain("Payment or refund status");
  expect(await offered("u-cohost-later")).not.toContain(
    "Payment or refund status",
  );
});

const reasonsOffered = (
  ctx: NonNullable<Awaited<ReturnType<typeof buildSupportContext>>>,
) =>
  flowsForContext(ctx)
    .filter((f) => f.category === "NO_SHOW")
    .flatMap((f) =>
      Object.values(f.nodes).flatMap((n) =>
        n.kind === "TERMINAL" && n.reason ? [n.reason] : [],
      ),
    );

it("gives a paid trial's expert the host flow, so 'I was there' is the host's dispute", async () => {
  mockPrisma.appointment.findUnique.mockResolvedValueOnce({
    ...(await mockPrisma.appointment.findUnique.getMockImplementation()?.()),
    appointmentType: "MENTORSHIP",
    webinar: null,
    trial: {
      mentorshipPlan: { expertProfile: { userId: "u-trial-expert" } },
    },
  });
  const ctx = await buildSupportContext(
    "t1",
    "appt1",
    "u-trial-expert",
    "NO_SHOW",
  );
  expect(ctx?.isProvider).toBe(true);
  // The read asks for the trial plan's author, as the report judgement does.
  const select = mockPrisma.appointment.findUnique.mock.calls[0][0].select;
  expect(select.trial).toEqual({
    select: {
      mentorshipPlan: {
        select: { expertProfile: { select: { userId: true } } },
      },
    },
  });
  expect(reasonsOffered(ctx!)).toContain("provider_attended");
  expect(reasonsOffered(ctx!)).not.toContain("attendee_attended");
});

it("offers the report for the ended session the page names while upcoming actions keep the next session", async () => {
  const future = new Date(Date.now() + 24 * 3_600_000);
  mockPrisma.appointment.findUnique.mockResolvedValue({
    ...(await mockPrisma.appointment.findUnique.getMockImplementation()?.()),
    appointmentType: "MENTORSHIP",
    webinar: null,
    mentorship: {
      mentorshipPlan: { title: "S", expertProfile: { userId: "u-host" } },
    },
    occurrences: [
      {
        id: "slot-a",
        startsAt: PAST_START,
        endsAt: PAST_END,
        isTentative: false,
        completionStatus: "COMPLETED",
      },
      {
        id: "slot-b",
        startsAt: future,
        endsAt: new Date(future.getTime() + 3_600_000),
        isTentative: false,
        completionStatus: "SCHEDULED",
      },
    ],
  });
  const onA = await buildSupportContext(
    "t1",
    "appt1",
    "u-learner",
    undefined,
    "slot-a",
  );
  expect(onA).toMatchObject({
    stage: "UPCOMING",
    reportOccurrenceId: "slot-a",
  });
  expect(onA!.reportSessions.map((r) => r.id)).toEqual(["slot-a"]);
  expect(reasonsOffered(onA!)).toContain("attendee_attended");

  // The future session cannot be reported on, so its page offers no report.
  const onB = await buildSupportContext(
    "t1",
    "appt1",
    "u-learner",
    undefined,
    "slot-b",
  );
  expect(onB!.reportSessions).toEqual([]);
  expect(reasonsOffered(onB!)).toEqual([]);
});

it("picks the only ended session for a report, and none when several ended and none is named", async () => {
  const earlier = new Date(PAST_START.getTime() - 48 * 3_600_000);
  mockPrisma.appointment.findUnique.mockResolvedValue({
    ...(await mockPrisma.appointment.findUnique.getMockImplementation()?.()),
    occurrences: [
      {
        id: "slot-old",
        startsAt: earlier,
        endsAt: new Date(earlier.getTime() + 3_600_000),
        isTentative: false,
        completionStatus: "COMPLETED",
      },
      {
        id: "slot-a",
        startsAt: PAST_START,
        endsAt: PAST_END,
        isTentative: false,
        completionStatus: "COMPLETED",
      },
    ],
  });
  const ctx = await buildSupportContext("t1", "appt1", "u-learner", "NO_SHOW");
  expect(ctx!.reportSessions.map((r) => r.id)).toEqual(["slot-a", "slot-old"]);
  expect(ctx!.reportOccurrenceId).toBeNull();
});

it("offers a learner only the ended sessions their seat held, and a host every one", async () => {
  const earlier = new Date(PAST_START.getTime() - 48 * 3_600_000);
  const twoEnded = {
    ...(await mockPrisma.appointment.findUnique.getMockImplementation()?.()),
    occurrences: [
      {
        id: "slot-old",
        startsAt: earlier,
        endsAt: new Date(earlier.getTime() + 3_600_000),
        isTentative: false,
        completionStatus: "VOIDED",
      },
      {
        id: "slot-a",
        startsAt: PAST_START,
        endsAt: PAST_END,
        isTentative: false,
        completionStatus: "COMPLETED",
      },
    ],
  };
  // The learner took their seat a day after the first session.
  mockPrisma.appointment.findUnique.mockResolvedValue({
    ...twoEnded,
    participants: [{ createdAt: new Date(earlier.getTime() + 86_400_000) }],
  });

  const late = await buildSupportContext("t1", "appt1", "u-late", "NO_SHOW");
  expect(late!.reportSessions.map((r) => r.id)).toEqual(["slot-a"]);
  expect(late!.reportOccurrenceId).toBe("slot-a");

  // Naming the session they were not in opens no report on it.
  const onOld = await buildSupportContext(
    "t1",
    "appt1",
    "u-late",
    "NO_SHOW",
    "slot-old",
  );
  expect(onOld!.reportSessions).toEqual([]);
  expect(onOld!.reportOccurrenceId).toBeNull();
  expect(reasonsOffered(onOld!)).toEqual([]);

  // The read asks for the caller's own live learner seat.
  const select = mockPrisma.appointment.findUnique.mock.calls[0][0].select;
  expect(select.participants).toEqual({
    where: {
      userId: "u-late",
      role: "LEARNER",
      status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
    },
    orderBy: { id: "asc" },
    select: {
      createdAt: true,
      holdStartedAt: true,
      sessionsSold: true,
      payment: { select: { createdAt: true } },
      // The case is sized from the payment that funded the seat.
      paymentId: true,
      // A class seat's own refund ladder.
      cancellationPolicy: POLICY_TERMS_INCLUDE,
    },
  });

  // The host of both sessions has no learner seat and reports on either.
  mockPrisma.appointment.findUnique.mockResolvedValue(twoEnded);
  const host = await buildSupportContext("t1", "appt1", "u-owner", "NO_SHOW");
  expect(host!.reportSessions.map((r) => r.id)).toEqual(["slot-a", "slot-old"]);
});

it("reads an extra session by its class: the expert hosts it, and no report or refund is offered on it", async () => {
  const [shape] = [await mockPrisma.appointment.findUnique()];
  mockPrisma.appointment.findUnique.mockResolvedValue({
    ...shape,
    appointmentType: "EXTRA_SESSION",
    webinar: null,
    extraOf: {
      mentorship: null,
      class: { classPlan: { ...shape.webinar.webinarPlan, title: "Algebra" } },
    },
  });

  const host = await buildSupportContext("t1", "appt1", "u-owner", "NO_SHOW");
  expect(host).toMatchObject({ isProvider: true, planTitle: "Algebra" });

  const learner = await buildSupportContext("t1", "appt1", "u-x", "NO_SHOW");
  expect(learner).toMatchObject({
    isProvider: false,
    reportSessions: [],
    reportOccurrenceId: null,
    refundPctIfCancelledNow: null,
  });
});
