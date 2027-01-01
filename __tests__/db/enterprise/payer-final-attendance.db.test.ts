/**
 * An organisation that only pays for a member's session learns whether it took place when the
 * verdict is final: nobody can report it any more, or a person settled it. Until then every
 * answer it gets is the same whatever was recorded. The organisation that hosts keeps its view.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { Prisma } from "@prisma/client";

vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata" }),
}));
for (const client of [
  "DetailPageClient",
  "DelivererDetailClient",
  "OrgActorDetail",
]) {
  vi.doMock(
    `../../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/${client}`,
    () => ({ __esModule: true, default: () => null, [client]: () => null }),
  );
}

import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  rowStatus,
  type AppointmentRow,
} from "../../../app/dashboard/organization/[orgId]/appointments/AppointmentsPageClient";
import type { OrgActorDetailProps } from "../../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgActorDetail";
import { GET as listCalls } from "../../../app/api/organizations/[orgId]/stream/calls/route";
import { GET as listSupportCases } from "../../../app/api/organizations/[orgId]/support-threads/route";
import { GET as previewCancel } from "../../../app/api/appointments/[appointmentId]/cancel/preview/route";
import { listRecordingsScoped } from "../../../lib/api/scope/list-recordings";
import { orgActorStatus } from "../../../lib/appointments/org-actor-status";
import { getOrgAppointments } from "../../../lib/data/org-appointments";
import { getOrgSponsoredGroupSeats } from "../../../lib/data/org-sponsored-seats";
import { readRecordingLibrary } from "../../../lib/data/recording-library";
import { parseLibraryQuery } from "../../../lib/library/library-query";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import { orgOperator, sessionUser } from "../booking/harness-edges";
import { seedWebinar } from "../booking/harness-seats";
import { addMember, seedSponsorOrg, type SponsorOrg } from "./harness-sponsor";

const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

type Session = Partial<Prisma.AppointmentOccurrenceUncheckedCreateInput>;
/** Every verdict on a session that ended three hours ago and can still change. */
const OPEN: Record<string, { session: Session; booking?: "COMPLETED" }> = {
  "not judged yet": { session: {} },
  held: {
    session: {
      completionStatus: "COMPLETED",
      outcome: "HELD",
      outcomeAt: ago(1),
    },
    booking: "COMPLETED",
  },
  "learner absent": {
    session: {
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      outcomeAt: ago(1),
    },
    booking: "COMPLETED",
  },
  "cut short": {
    session: {
      completionStatus: "VOIDED",
      outcome: "CUT_SHORT",
      outcomeAt: ago(1),
      voidedAt: ago(1),
    },
  },
  "nobody joined, with our team": {
    session: {
      completionStatus: "UNVERIFIED",
      outcome: "NOBODY_JOINED",
      outcomeAt: ago(1),
    },
  },
  "disputed past the window": {
    session: {
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      outcomeAt: ago(60),
    },
    booking: "COMPLETED",
  },
};
const FINAL: Record<
  string,
  { session: Session; booking?: "COMPLETED"; reads: string }
> = {
  held: {
    session: {
      completionStatus: "COMPLETED",
      outcome: "HELD",
      outcomeAt: ago(49),
    },
    booking: "COMPLETED",
    reads: "Attended",
  },
  "learner absent, confirmed": {
    session: {
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      outcomeAt: ago(49),
      outcomeConfirmedAt: ago(1),
    },
    booking: "COMPLETED",
    reads: "Missed",
  },
  "cut short, agreed early": {
    session: {
      completionStatus: "VOIDED",
      outcome: "CUT_SHORT",
      outcomeAt: ago(2),
      voidedAt: ago(2),
      outcomeConfirmedAt: ago(1),
    },
    reads: "Missed",
  },
  "lost to an outage": {
    session: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: ago(1),
      voidedAt: ago(1),
    },
    reads: "Missed",
  },
};

let sponsor: SponsorOrg;
beforeEach(async () => {
  sponsor = await seedSponsorOrg();
});

/** A one-to-one on an independent expert's plan, on the sponsor's invoice, with a recorded call. */
async function paidSession(
  { session, booking }: { session: Session; booking?: "COMPLETED" },
  {
    kind = "consultation" as "consultation" | "mentorship",
    hostOrgId = null as string | null,
    endedHoursAgo = 3,
  } = {},
) {
  const [host, learner] = await Promise.all([seedHost(), seedLearner()]);
  const startsAt = ago(endedHoursAgo + 1);
  const seeded = await seedOneToOne(
    kind,
    host,
    learner,
    { startsAt, endsAt: ago(endedHoursAgo) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const { appointmentId } = seeded;
  if (hostOrgId) {
    await prisma.consultationPlan.update({
      where: { id: seeded.planId },
      data: { organizationId: hostOrgId },
    });
  }
  await prisma.appointment.update({
    where: { id: appointmentId },
    data: {
      organization: { connect: { id: sponsor.orgId } },
      ...(booking && { consultation: { update: { status: booking } } }),
    },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true, amountPaise: true },
  });
  await prisma.$transaction([
    prisma.paymentLeg.deleteMany({ where: { paymentId: payment.id } }),
    prisma.payment.update({
      where: { id: payment.id },
      data: {
        organizationId: sponsor.orgId,
        paymentIntent: `org_invoice_${randomUUID()}`,
        legs: {
          create: [
            { source: "INVOICE_ACCRUAL", amountPaise: payment.amountPaise },
          ],
        },
      },
    }),
  ]);
  const occurrence = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: occurrence.id },
    data: session,
  });
  await prisma.meeting.create({
    data: {
      streamCallId: `call-${randomUUID()}`,
      appointmentOccurrenceId: occurrence.id,
      organizationId: sponsor.orgId,
      endedAt: ago(endedHoursAgo),
      endedReason: "CALL_ENDED",
      recordings: {
        create: {
          title: "Session recording",
          recordingUrl: "https://recordings.invalid/1",
          durationInMinutes: 60,
          status: "READY",
          organizationId: sponsor.orgId,
          recordedAt: ago(endedHoursAgo),
        },
      },
    },
  });
  return {
    appointmentId,
    occurrenceId: occurrence.id,
    expertProfileId: host.expertProfileId,
    learnerUserId: learner.userId,
    expertUserId: host.userId,
  };
}

const rows = async (orgId: string, status?: "confirmed" | "completed") =>
  JSON.parse(
    JSON.stringify((await getOrgAppointments(orgId, { status })).items),
  ) as (AppointmentRow & { updatedAt: string })[];

function actAs(orgId: string, membershipId: string, userId: string) {
  orgOperator.current = {
    member: {
      id: membershipId,
      role: "OWNER",
      status: "ACTIVE",
      persona: null,
    },
    org: { name: "Sponsor" },
    session: { user: { id: userId, role: "USER" } },
  };
  return orgId;
}

async function page(appointmentId: string) {
  actAs(sponsor.orgId, sponsor.owner.membershipId, sponsor.owner.userId);
  const { default: Page } =
    await import("../../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/page");
  return (
    (await Page({
      params: Promise.resolve({ orgId: sponsor.orgId, appointmentId }),
    })) as ReactElement<OrgActorDetailProps>
  ).props;
}

const everyone = async () =>
  (
    await readRecordingLibrary({
      userId: sponsor.owner.userId,
      owner: { kind: "org", orgId: sponsor.orgId, everyone: true },
      query: parseLibraryQuery(() => null),
    })
  ).total;
const recordings = async () =>
  (
    await listRecordingsScoped({
      scope: { kind: "org", orgId: sponsor.orgId },
      userId: "",
    })
  ).total;
async function calls() {
  actAs(sponsor.orgId, sponsor.owner.membershipId, sponsor.owner.userId);
  const res = await listCalls(
    new NextRequest("http://localhost/x?withRecordings=1"),
    { params: Promise.resolve({ orgId: sponsor.orgId }) },
  );
  return (await res.json()).data as {
    endedAt: string | null;
    endedReason: string | null;
    recordings: object[];
  }[];
}

/** The refund quote as the payer's owner asks for it, by hand once the page offers no cancel. */
async function cancelPreview(appointmentId: string) {
  sessionUser.current = { id: sponsor.owner.userId, role: "USER" };
  const res = await previewCancel(new Request("http://localhost/x"), {
    params: Promise.resolve({ appointmentId }),
  });
  return { status: res.status, body: await res.json() };
}

/** Everything in an answer except what identifies or dates this one booking. */
const shape = (answer: unknown) =>
  JSON.stringify(answer)
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time");

/** Every organisation-side reading of the sponsor's one booking. */
async function readAll(appointmentId: string) {
  const [row] = await rows(sponsor.orgId);
  const props = await page(appointmentId);
  return {
    row,
    props,
    shape: shape({
      row,
      props,
      calls: await calls(),
      library: await everyone(),
      recordings: await recordings(),
    }),
  };
}

describe("before the verdict is final", () => {
  it("every answer is the same, whatever was recorded", async () => {
    const shapes = new Map<string, string>();
    for (const [name, verdict] of Object.entries(OPEN)) {
      sponsor = await seedSponsorOrg();
      const { appointmentId } = await paidSession(verdict);
      const all = await readAll(appointmentId);
      shapes.set(name, all.shape);

      expect
        .soft(rowStatus(all.row).label, name)
        .toBe("Waiting for confirmation");
      expect
        .soft(orgActorStatus(all.props.meta)?.label, name)
        .toBe("Waiting for confirmation");
      expect.soft(all.row.updatedAt, name).toBe(all.row.createdAt);
      expect.soft(await rows(sponsor.orgId, "completed"), name).toEqual([]);
      expect.soft(await rows(sponsor.orgId, "confirmed"), name).toHaveLength(1);
      expect.soft(all.props.shared?.recordings, name).toBe(0);
      expect.soft(all.props.canCancel, name).toBe(false);
      expect.soft(all.props.reschedule, name).toBeNull();
      expect.soft(await cancelPreview(appointmentId), name).toMatchObject({
        status: 409,
        body: { code: "SESSION_AWAITS_CONFIRMATION" },
      });
      expect
        .soft(await calls(), name)
        .toMatchObject([{ endedAt: null, endedReason: null, recordings: [] }]);
    }
    const unjudged = shapes.get("not judged yet");
    for (const [name, answer] of shapes) {
      expect.soft(answer, name).toBe(unjudged);
    }
  });

  it("a staff ruling settles it at once, and a refused ruling does not", async () => {
    const { appointmentId, occurrenceId } = await paidSession(OPEN.held);
    const log = (status: string) =>
      prisma.opsActionLog.create({
        data: {
          actorRole: "ADMIN",
          surface: "classSeries.support",
          action: "session.set-outcome",
          targetKind: "AppointmentOccurrence",
          targetId: occurrenceId,
          reason: "Both were there",
          after: { status },
        },
      });
    await log("FAILED");
    expect(rowStatus((await rows(sponsor.orgId))[0]).label).toBe(
      "Waiting for confirmation",
    );
    await log("SUCCEEDED");
    expect(rowStatus((await rows(sponsor.orgId))[0]).label).toBe("Attended");
    expect(orgActorStatus((await page(appointmentId)).meta)?.label).toBe(
      "Attended",
    );
  });
});

describe("once the verdict is final", () => {
  it.each(Object.entries(FINAL))("%s", async (_name, verdict) => {
    const { appointmentId } = await paidSession(verdict);
    const { row, props } = await readAll(appointmentId);
    expect(rowStatus(row).label).toBe(verdict.reads);
    expect(orgActorStatus(props.meta)?.label).toBe(verdict.reads);
    expect(props.shared?.recordings).toBe(1);
    expect(await everyone()).toBe(1);
    expect(await recordings()).toBe(1);
    expect((await calls())[0]).toMatchObject({
      endedReason: "CALL_ENDED",
      recordings: [{}],
    });
    expect(await rows(sponsor.orgId, "completed")).toHaveLength(
      verdict.booking ? 1 : 0,
    );
  });
});

it("a plan with a session still ahead keeps its word, and only its open session waits", async () => {
  const { appointmentId, occurrenceId, expertProfileId } = await paidSession(
    { session: OPEN.held.session },
    { kind: "mentorship" },
  );
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId,
      ordinal: 2,
      startsAt: ago(-48),
      endsAt: ago(-49),
      expertProfileId,
    },
  });
  const [row] = await rows(sponsor.orgId);
  expect(rowStatus(row).label).toBe("Confirmed");
  const words = async () =>
    (await page(appointmentId)).meta.sessions.map((s) => s.attendance);
  expect(await words()).toEqual(["WAITING", null]);

  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { outcomeAt: ago(49) },
  });
  expect(await words()).toEqual(["ATTENDED", null]);
});

it("an organisation that pays for a session it also hosts keeps the host's view", async () => {
  const { appointmentId } = await paidSession(OPEN.held, {
    hostOrgId: sponsor.orgId,
  });
  const { row, props } = await readAll(appointmentId);
  expect(rowStatus(row).label).toBe("Completed");
  expect(row.occurrences[0]).toMatchObject({ outcome: "HELD" });
  expect(orgActorStatus(props.meta)?.label).toBe("Completed");
  expect(props.shared?.recordings).toBe(1);
  expect((await calls())[0]).toMatchObject({ endedReason: "CALL_ENDED" });
  expect(await rows(sponsor.orgId, "completed")).toHaveLength(1);
});

it("a seat paid for at another host's webinar waits too, and never reads missed before it starts", async () => {
  const webinar = await seedWebinar({ capacity: 5 });
  const member = await addMember(sponsor.orgId, "MEMBER");
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "NONE",
      paymentIntent: `org_invoice_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: member.userId,
      appointmentId: webinar.appointmentId,
      organizationId: sponsor.orgId,
      isMockPayment: true,
      legs: {
        create: [{ source: "INVOICE_ACCRUAL", amountPaise: BigInt(50_000) }],
      },
    },
    select: { id: true },
  });
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: member.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      organizationId: sponsor.orgId,
    },
    select: { id: true },
  });
  const attendance = async () =>
    (await getOrgSponsoredGroupSeats(sponsor.orgId)).items[0].attendance;
  expect(await attendance()).toBeNull();

  const occurrence = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId },
    select: { id: true },
  });
  const judge = (data: Session) =>
    prisma.appointmentOccurrence.update({
      where: { id: occurrence.id },
      data: {
        startsAt: ago(4),
        endsAt: ago(3),
        completionStatus: "COMPLETED",
        outcome: "HELD",
        ...data,
      },
    });
  await judge({ outcomeAt: ago(1) });
  expect(await attendance()).toBe("WAITING");

  await prisma.appointmentParticipant.update({
    where: { id: seat.id },
    data: { status: "ATTENDED" },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `call-${randomUUID()}`,
      appointmentOccurrenceId: occurrence.id,
      attendanceSettledAt: ago(1),
    },
    select: { id: true },
  });
  await prisma.meetingPresence.create({
    data: {
      meetingId: meeting.id,
      appointmentOccurrenceId: occurrence.id,
      userId: member.userId,
      userSessionId: randomUUID(),
      joinedAt: ago(4),
      leftAt: ago(3),
    },
  });
  expect(await attendance()).toBe("WAITING");

  await judge({ outcomeAt: ago(49) });
  expect(await attendance()).toBe("ATTENDED");
  await prisma.meetingPresence.deleteMany({ where: { meetingId: meeting.id } });
  await prisma.appointmentParticipant.update({
    where: { id: seat.id },
    data: { status: "CONFIRMED" },
  });
  expect(await attendance()).toBe("ABSENT");
});

/** A member's own request about a booking of the sponsor's. */
const fileCase = (
  booking: { appointmentId: string; learnerUserId: string },
  data: Partial<Prisma.SupportCaseUncheckedCreateInput>,
) =>
  prisma.supportCase.create({
    data: {
      referenceNumber: `T-${randomUUID().slice(0, 12)}`,
      title: "Private title",
      description: "Private words",
      category: "NO_SHOW",
      requesterUserId: booking.learnerUserId,
      submitterUserId: booking.learnerUserId,
      organizationId: sponsor.orgId,
      appointmentId: booking.appointmentId,
      scopeKey: randomUUID(),
      ...data,
    },
  });

/** Support › Members' sessions, as its page and the overview's counts ask for it. */
async function supportCases(query = "") {
  actAs(sponsor.orgId, sponsor.owner.membershipId, sponsor.owner.userId);
  const res = await listSupportCases(
    new NextRequest(`http://localhost/x${query}`),
    { params: Promise.resolve({ orgId: sponsor.orgId }) },
  );
  const { data, withheld, pagination } = await res.json();
  return {
    rows: data as { id: string; category: string; outcome?: string | null }[],
    withheld: withheld.sensitivePersonal as number,
    total: pagination.total as number,
  };
}
const NOTHING = { rows: [], withheld: 0, total: 0 };

describe("a member's complaint about whether the session took place", () => {
  const KINDS: Record<
    string,
    Partial<Prisma.SupportCaseUncheckedCreateInput>
  > = {
    "a no-show report": { category: "NO_SHOW" },
    "a no-show request from the help form": { category: "EXPERT_NO_SHOW" },
    "a report filed under another subject since": {
      category: "OTHER",
      flowReason: "attendee_attended",
    },
    "a handed-over report under another subject": {
      category: "OTHER",
      issueType: "EXPERT_NO_SHOW",
    },
  };

  it.each(Object.entries(OPEN))(
    "says nothing to the payer before the verdict is final: %s",
    async (_name, verdict) => {
      const booking = await paidSession(verdict);
      for (const kind of Object.values(KINDS)) {
        await fileCase(booking, {
          ...kind,
          appointmentOccurrenceId: booking.occurrenceId,
        });
        await fileCase(booking, kind);
      }
      await fileCase(booking, {
        flowReason: "attendee_no_show",
        requesterUserId: booking.expertUserId,
        submitterUserId: booking.expertUserId,
      });
      expect.soft(await supportCases()).toEqual(NOTHING);
      expect.soft(await supportCases("?status=OPEN")).toEqual(NOTHING);
      expect.soft(await supportCases("?category=NO_SHOW")).toEqual(NOTHING);
    },
  );

  it.each([
    ["held", "Attended"],
    ["learner absent, confirmed", "Missed"],
    ["cut short, agreed early", "Cut short"],
    ["lost to an outage", "Lost to a platform outage"],
  ])(
    "is listed with the outcome and none of its words once final: %s",
    async (name, outcome) => {
      const booking = await paidSession(FINAL[name]);
      const filed = await fileCase(booking, {
        appointmentOccurrenceId: booking.occurrenceId,
      });
      await fileCase(booking, { category: "EXPERT_NO_SHOW" });
      const answer = await supportCases();
      expect(answer).toMatchObject({
        rows: [{ id: filed.id, category: "NO_SHOW", outcome }],
        withheld: 1,
        total: 1,
      });
      expect(JSON.stringify(answer)).not.toContain("Private");
    },
  );

  it("waits while the session still runs, and for the session it was filed about only", async () => {
    const booking = await paidSession(
      { session: FINAL.held.session },
      { kind: "mentorship" },
    );
    const session = (ordinal: number, startsAt: Date, endsAt: Date) =>
      prisma.appointmentOccurrence.create({
        data: {
          appointmentId: booking.appointmentId,
          ordinal,
          startsAt,
          endsAt,
          expertProfileId: booking.expertProfileId,
        },
      });
    const earlier = await fileCase(booking, { createdAt: ago(2.5) });
    await session(2, ago(2), ago(1));
    const running = await session(3, ago(0.5), ago(-0.5));
    await fileCase(booking, { appointmentOccurrenceId: running.id });
    await fileCase(booking, { category: "EXPERT_NO_SHOW" });
    expect(await supportCases()).toMatchObject({
      rows: [{ id: earlier.id }],
      withheld: 0,
      total: 1,
    });
  });

  it("stays with the host, and every other kind of request stays with the payer", async () => {
    const hosted = await paidSession(OPEN.held, { hostOrgId: sponsor.orgId });
    const asHost = await fileCase(hosted, {
      appointmentOccurrenceId: hosted.occurrenceId,
    });
    await fileCase(hosted, { category: "EXPERT_NO_SHOW" });
    const paid = await paidSession(OPEN.held);
    const others = await Promise.all([
      fileCase(paid, { category: "TECHNICAL" }),
      fileCase(paid, { category: "PAYMENT_STATUS" }),
      fileCase(paid, { category: null, flowKey: "start" }),
      // The organisation's own case about the session.
      fileCase(paid, {
        ownershipScope: "ORG_OPERATIONS",
        requesterUserId: sponsor.owner.userId,
        submitterUserId: sponsor.owner.userId,
      }),
    ]);
    await fileCase(paid, { category: "SAFETY_CONCERN" });
    const answer = await supportCases();
    expect(answer.rows.map((r) => r.id).sort()).toEqual(
      [asHost, ...others].map((c) => c.id).sort(),
    );
    expect(answer.rows.some((r) => "outcome" in r)).toBe(false);
    expect(answer.withheld).toBe(2);
  });
});
