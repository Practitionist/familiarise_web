/**
 * A session parked for ops (`AWAITING_HUMAN`) holds its booking, on real Postgres:
 *  - auto-complete's final CAS on each of the five kinds refuses a booking whose
 *    session was parked after the cohort read;
 *  - a stored COMPLETED booking with a parked session reads "Waiting on a
 *    decision" through every list and detail reader, and a free one, whose
 *    no-join completes, still reads Completed.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  gate,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
// Another suite's past SCHEDULED session is left undecided rather than asked of Stream.
vi.mock("../../../lib/booking/session-outcome-sweep", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/session-outcome-sweep")
  >("../../../lib/booking/session-outcome-sweep")),
  decideSlotOutcome: vi.fn(async function () {
    return {
      kind: "deferred",
      reason: "stream-budget",
    };
  }),
  alertStaleNeedsHuman: vi.fn(async () => undefined),
}));

/** The booking whose session a concurrent writer parks just before its completing CAS. */
const mockPark: { entityId: string | null; occurrenceId: string | null } =
  vi.hoisted(() => ({
    entityId: null,
    occurrenceId: null,
  }));
// The completion notices stage for real; the spy records which booking asked.
vi.mock("../../../lib/email/senders/booking", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/email/senders/booking")
  >("../../../lib/email/senders/booking");
  return {
    ...actual,
    stageAppointmentCompletedEmails: vi.fn(
      actual.stageAppointmentCompletedEmails,
    ),
  };
});

/** Pauses the next ops session write inside its transaction, once. */
const mockOpsPause: { pause: (() => Promise<void>) | null } = vi.hoisted(
  () => ({ pause: null }),
);
/** Called with each appointment a writer asks the appointment lock for; the lock waits for it. */
const mockLockAsked: {
  seen: ((appointmentId: string) => void | Promise<void>) | null;
} = vi.hoisted(() => ({
  seen: null,
}));
vi.mock("../../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/appointmentlock")
  >("../../../utils/appointmentlock");
  return {
    ...actual,
    withAppointmentLock: async (
      ...args: Parameters<typeof actual.withAppointmentLock>
    ) => {
      await mockLockAsked.seen?.(args[0]);
      return actual.withAppointmentLock(...args);
    },
  };
});
vi.mock("../../../lib/booking/transitions", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/transitions")
  >("../../../lib/booking/transitions");
  type Helper = (
    tx: Prisma.TransactionClient,
    args: { where: { id: string } },
  ) => Promise<unknown>;
  const parkedFirst =
    (helper: Helper): Helper =>
    async (tx, args) => {
      if (mockPark.occurrenceId && mockPark.entityId === args.where.id) {
        await tx.appointmentOccurrence.update({
          where: { id: mockPark.occurrenceId },
          data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
        });
      }
      return helper(tx, args);
    };
  // The ops door's session write, paused before its commit while it holds the appointment lock.
  const opsWrite = actual.transitionOccurrenceCompletion as unknown as Helper;
  return {
    ...actual,
    transitionOccurrenceCompletion: (async (tx, args) => {
      const result = await opsWrite(tx, args);
      const pause = mockOpsPause.pause;
      mockOpsPause.pause = null;
      if (pause) await pause();
      return result;
    }) satisfies Helper,
    transitionWebinarEvent: parkedFirst(
      actual.transitionWebinarEvent as unknown as Helper,
    ),
    transitionClassEvent: parkedFirst(
      actual.transitionClassEvent as unknown as Helper,
    ),
    transitionConsultationRequest: parkedFirst(
      actual.transitionConsultationRequest as unknown as Helper,
    ),
    transitionSubscriptionRequest: parkedFirst(
      actual.transitionSubscriptionRequest as unknown as Helper,
    ),
    transitionTrial: parkedFirst(actual.transitionTrial as unknown as Helper),
  };
});

import * as bookingEmails from "../../../lib/email/senders/booking";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import redis from "../../../lib/redis";
import { readBookingOps } from "../../../lib/backoffice/booking-ops-read";
import { readConsulteeEvents } from "../../../lib/data/consultee-events-read";
import { readConsultantAppointmentsPage } from "../../../lib/data/consultant-appointments";
import {
  readAppointmentDetail,
  scopeAppointmentDetail,
} from "../../../lib/data/appointment-detail";
import {
  orgActorStatus,
  orgActorStatusFacts,
} from "../../../lib/appointments/org-actor-status";
import { listAppointmentsScoped } from "../../../lib/api/scope/list-appointments";
import { getStaffAppointments } from "../../../lib/data/staff-appointments";
import { readCaseBooking } from "../../../lib/support/case-workspace";
import { caseBookingStatus } from "../../../lib/support/case-booking-status";
import { mapConsulteeEvents } from "../../../lib/appointments/map-consultee";
import { mapConsultantAppointments } from "../../../lib/appointments/map-consultant";
import { mapAppointmentDetail } from "../../../lib/appointments/map-detail";
import { toPresentationInput } from "../../../lib/appointments/presentation-input";
import {
  appointmentStatusChip,
  appointmentStatusLine,
} from "../../../lib/appointments/occurrences";
import { deriveBookingPresentation } from "../../../lib/dashboard/money-state";
import {
  staffStatus,
  staffStatusLine,
} from "../../../components/dashboard/shared/staff-appointment-status";
import {
  rowStatus,
  type AppointmentRow,
} from "../../../app/dashboard/organization/[orgId]/appointments/AppointmentsPageClient";

const DAY_MS = 24 * HOUR_MS;
/** Ended three hours ago: past the one-hour completion buffer. */
const pastWindow = () => {
  const startsAt = new Date(Date.now() - 4 * HOUR_MS);
  return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
};

async function deliveredSession(
  appointmentId: string,
  consultantProfileId: string,
) {
  const { startsAt, endsAt } = pastWindow();
  return prisma.appointmentOccurrence.create({
    data: {
      appointmentId,
      ordinal: 1,
      startsAt,
      endsAt,
      isTentative: false,
      expertProfileId: consultantProfileId,
      completionStatus: "COMPLETED",
      completedAt: endsAt,
    },
  });
}

type Seeded = {
  entityId: string;
  occurrenceId: string;
  status: () => Promise<string>;
};

/** One booking per kind whose single session ran and was delivered: auto-complete's cohort. */
const SEEDS: Record<string, () => Promise<Seeded>> = {
  async webinar() {
    const host = await seedHost();
    const plan = await prisma.webinarPlan.create({
      data: {
        title: `Parked webinar ${randomUUID().slice(0, 8)}`,
        pricePaise: BigInt(50_000),
        maxParticipants: 10,
        expertProfileId: host.expertProfileId,
      },
    });
    const webinar = await prisma.webinar.create({
      data: {
        webinarPlanId: plan.id,
        status: "SCHEDULED",
        maxParticipants: 10,
      },
    });
    const appointment = await prisma.appointment.create({
      data: { appointmentType: "WEBINAR", webinarId: webinar.id },
    });
    const occ = await deliveredSession(appointment.id, host.expertProfileId);
    return {
      entityId: webinar.id,
      occurrenceId: occ.id,
      status: async () =>
        (await prisma.webinar.findUniqueOrThrow({ where: { id: webinar.id } }))
          .status,
    };
  },
  async class() {
    const host = await seedHost();
    const plan = await prisma.classPlan.create({
      data: {
        title: `Parked class ${randomUUID().slice(0, 8)}`,
        pricePaise: BigInt(10_000),
        totalSessions: 1,
        expertProfileId: host.expertProfileId,
      },
    });
    const cls = await prisma.class.create({
      data: { classPlanId: plan.id, status: "SCHEDULED" },
    });
    const appointment = await prisma.appointment.create({
      data: { appointmentType: "CLASS", classId: cls.id },
    });
    const occ = await deliveredSession(appointment.id, host.expertProfileId);
    return {
      entityId: cls.id,
      occurrenceId: occ.id,
      status: async () =>
        (await prisma.class.findUniqueOrThrow({ where: { id: cls.id } }))
          .status,
    };
  },
  async consultation() {
    const seeded = await seedOneToOne(
      "consultation",
      await seedHost(),
      await seedConsultee(),
      pastWindow(),
      {
        status: "APPROVED",
        isTentative: false,
        completionStatus: "COMPLETED",
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    const id = seeded.consultationId!;
    return {
      entityId: id,
      occurrenceId: seeded.occurrenceId,
      status: async () =>
        (await prisma.consultation.findUniqueOrThrow({ where: { id } })).status,
    };
  },
  async subscription() {
    const host = await seedHost();
    const buyer = await seedConsultee();
    const now = Date.now();
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Parked plan",
        pricePaise: BigInt(100_000),
        totalSessions: 1,
        sessionsPerWeek: 1,
        durationInMonths: 1,
        expertProfileId: host.expertProfileId,
      },
    });
    const subscription = await prisma.mentorship.create({
      data: {
        mentorshipPlanId: plan.id,
        requestedById: buyer.learnerProfileId,
        status: "APPROVED",
        bookingSource: "DIRECT_CHECKOUT",
        sessionsTotal: 1,
        schedulingPeriodStartsAt: new Date(now - 2 * DAY_MS),
        schedulingPeriodEndsAt: new Date(now + 5 * DAY_MS),
        planEndsAt: new Date(now + 25 * DAY_MS),
        schedulingTimezone: "UTC",
      },
    });
    const appointment = await prisma.appointment.create({
      data: {
        appointmentType: "MENTORSHIP",
        mentorshipId: subscription.id,
      },
    });
    const occ = await deliveredSession(appointment.id, host.expertProfileId);
    return {
      entityId: subscription.id,
      occurrenceId: occ.id,
      status: async () =>
        (
          await prisma.mentorship.findUniqueOrThrow({
            where: { id: subscription.id },
          })
        ).status,
    };
  },
  async trial() {
    const host = await seedHost();
    const buyer = await seedConsultee();
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Parked trial plan",
        pricePaise: BigInt(100_000),
        expertProfileId: host.expertProfileId,
      },
    });
    const appointment = await prisma.appointment.create({
      data: { appointmentType: "TRIAL" },
    });
    const trial = await prisma.trial.create({
      data: {
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        status: "SCHEDULED",
        appointmentId: appointment.id,
      },
    });
    const occ = await deliveredSession(appointment.id, host.expertProfileId);
    return {
      entityId: trial.id,
      occurrenceId: occ.id,
      status: async () =>
        (await prisma.trial.findUniqueOrThrow({ where: { id: trial.id } }))
          .status,
    };
  },
};
const KINDS = Object.keys(SEEDS);

afterEach(() => {
  mockPark.entityId = null;
  mockPark.occurrenceId = null;
  mockOpsPause.pause = null;
  mockLockAsked.seen = null;
});

const completionNoticesFor = (appointmentId: string) =>
  (
    bookingEmails as unknown as {
      stageAppointmentCompletedEmails: Mock;
    }
  ).stageAppointmentCompletedEmails.mock.calls.filter((call: unknown[]) =>
    call.some(
      (arg: unknown) =>
        typeof arg === "object" &&
        arg !== null &&
        (arg as { appointmentId?: string }).appointmentId === appointmentId,
    ),
  ).length;

describe("a stalled Redis call on one booking's lock", () => {
  it("leaves that booking open and lets a later booking complete in the same run", async () => {
    const stalled = await SEEDS.consultation();
    const ready = await SEEDS.consultation();
    const appointmentOf = async (b: Seeded) =>
      (
        await prisma.appointmentOccurrence.findUniqueOrThrow({
          where: { id: b.occurrenceId },
          select: { appointmentId: true },
        })
      ).appointmentId;
    const stalledKey = `appointment-lock:${await appointmentOf(stalled)}`;
    const set = redis.set.bind(redis);
    const spy = vi
      .spyOn(redis, "set")
      .mockImplementation((key: string, ...rest: unknown[]) =>
        key === stalledKey
          ? new Promise<never>(() => undefined)
          : (set as (...a: unknown[]) => ReturnType<typeof redis.set>)(
              key,
              ...rest,
            ),
      );
    try {
      const startedAt = Date.now();
      await autoCompleteAppointments({ startedAt });
      expect({
        stalled: await stalled.status(),
        ready: await ready.status(),
        withinBudget: Date.now() - startedAt < 16_000,
      }).toEqual({
        stalled: "APPROVED",
        ready: "COMPLETED",
        withinBudget: true,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a stalled Redis health PING before one booking's lock", () => {
  it("leaves that booking open and lets a later booking complete in the same run", async () => {
    const stalled = await SEEDS.consultation();
    const ready = await SEEDS.consultation();
    const stalledAppointment = (
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: stalled.occurrenceId },
        select: { appointmentId: true },
      })
    ).appointmentId;
    let armed = false;
    let stalledPings = 0;
    // Outlive the health cache so the stalled booking's probe really sends a PING.
    mockLockAsked.seen = async (id) => {
      armed = id === stalledAppointment;
      if (armed) await new Promise((resolve) => setTimeout(resolve, 2_100));
    };
    const ping = redis.ping.bind(redis);
    const spy = vi.spyOn(redis, "ping").mockImplementation(() => {
      if (!armed) return ping();
      armed = false;
      stalledPings += 1;
      return new Promise<never>(() => undefined);
    });
    try {
      const startedAt = Date.now();
      await autoCompleteAppointments({ startedAt });
      expect({
        stalled: await stalled.status(),
        ready: await ready.status(),
        stalledPings,
        withinBudget: Date.now() - startedAt < 16_000,
      }).toEqual({
        stalled: "APPROVED",
        ready: "COMPLETED",
        stalledPings: 1,
        withinBudget: true,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a park through the ops door, uncommitted while auto-complete runs, keeps the booking open", () => {
  it.each(["consultation", "webinar"])(
    "%s: auto-complete waits for the door's lock, then its CAS sees the park; nothing is sent",
    async (kind) => {
      const booking = await SEEDS[kind]();
      const { appointmentId } =
        await prisma.appointmentOccurrence.findUniqueOrThrow({
          where: { id: booking.occurrenceId },
          select: { appointmentId: true },
        });
      const ops = await seedHost();
      // The door writes the park, then holds its transaction and the lock open.
      const paused = gate();
      mockOpsPause.pause = paused.park;
      const door = overturnSessionOutcome({
        occurrenceId: booking.occurrenceId,
        outcome: "INCONCLUSIVE",
        actorUserId: ops.userId,
      });
      await paused.arrived;
      // Auto-complete reads the booking as delivered: the park is not committed yet.
      const asked = new Promise<void>((resolve) => {
        mockLockAsked.seen = (id) => {
          if (id === appointmentId) resolve();
        };
      });
      const sweep = autoCompleteAppointments({ startedAt: Date.now() });
      // The race counts only if the sweep reached this booking's lock while the park was open.
      let askedFirst = false;
      try {
        askedFirst = await Promise.race([
          asked.then(() => true),
          sweep.then(() => false),
        ]);
      } finally {
        paused.open();
        await Promise.all([door, sweep]);
      }
      expect(askedFirst).toBe(true);

      expect({
        status: await booking.status(),
        notices: completionNoticesFor(appointmentId),
      }).toEqual({
        status: expect.not.stringMatching(/^COMPLETED$/),
        notices: 0,
      });
    },
  );
});

describe("auto-complete's final CAS refuses a booking with a parked session", () => {
  it.each(KINDS)("%s: a delivered booking completes", async (kind) => {
    const booking = await SEEDS[kind]();
    await autoCompleteAppointments({ startedAt: Date.now() });
    expect(await booking.status()).toBe("COMPLETED");
  });

  it.each(KINDS)(
    "%s: a session parked after the cohort read keeps it open",
    async (kind) => {
      const booking = await SEEDS[kind]();
      mockPark.entityId = booking.entityId;
      mockPark.occurrenceId = booking.occurrenceId;
      await autoCompleteAppointments({ startedAt: Date.now() });
      expect(await booking.status()).not.toBe("COMPLETED");
    },
  );
});

/** A consultation whose one past session was parked with `outcome`. */
async function parkedConsultation(
  status: "COMPLETED" | "APPROVED",
  outcome: "NOBODY_JOINED" | "INCONCLUSIVE",
  paid: boolean,
) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const window = {
    startsAt: new Date(Date.now() - 3 * DAY_MS),
    endsAt: new Date(Date.now() - 3 * DAY_MS + HOUR_MS),
  };
  const seeded = await seedOneToOne("consultation", host, learner, window, {
    status,
    isTentative: false,
    completionStatus: "UNVERIFIED",
    ...(paid && { payment: { status: "SUCCEEDED", expiresAt: null } }),
  });
  await prisma.appointmentOccurrence.update({
    where: { id: seeded.occurrenceId },
    data: { outcome },
  });
  return { host, learner, appointmentId: seeded.appointmentId };
}

/** A paid plan with two parked past sessions; a live one still has a session ahead. */
async function parkedPlan(planEnded: boolean) {
  const host = await seedHost();
  const learner = await seedConsultee();
  const start = Date.now() - 4 * DAY_MS;
  const seeded = await seedOneToOne(
    "subscription",
    host,
    learner,
    { startsAt: new Date(start), endsAt: new Date(start + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      completionStatus: "UNVERIFIED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  await prisma.appointmentOccurrence.update({
    where: { id: seeded.occurrenceId },
    data: { outcome: "NOBODY_JOINED" },
  });
  const extra = [
    { ordinal: 2, at: start + 2 * DAY_MS, parked: true },
    ...(planEnded
      ? []
      : [{ ordinal: 3, at: start + 9 * DAY_MS, parked: false }]),
  ];
  for (const row of extra) {
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: seeded.appointmentId,
        ordinal: row.ordinal,
        startsAt: new Date(row.at),
        endsAt: new Date(row.at + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        ...(row.parked && {
          completionStatus: "UNVERIFIED",
          outcome: "NOBODY_JOINED",
        }),
      },
    });
  }
  await prisma.mentorship.update({
    where: { id: seeded.mentorshipId! },
    data: {
      planEndsAt: new Date(Date.now() + (planEnded ? -1 : 20) * DAY_MS),
    },
  });
  return { host, learner, appointmentId: seeded.appointmentId };
}

/** The chip each list and detail reader gives the booking. */
async function labelsEverywhere(
  b: Awaited<ReturnType<typeof parkedConsultation>>,
) {
  const now = new Date();
  const learnerRow = mapConsulteeEvents(
    await readConsulteeEvents(b.learner.learnerProfileId, {
      kind: "personal",
    }),
    now,
  ).find((vm) => vm.appointmentId === b.appointmentId);
  const expertPage = await readConsultantAppointmentsPage({
    expertProfileId: b.host.expertProfileId,
    scope: { kind: "personal" },
  } as Parameters<typeof readConsultantAppointmentsPage>[0]);
  const expertRow = mapConsultantAppointments(
    {
      consultantId: b.host.expertProfileId,
      appointments: expertPage.rows,
    } as unknown as Parameters<typeof mapConsultantAppointments>[0],
    now,
  ).find((vm) => vm.appointmentId === b.appointmentId);
  const detail = scopeAppointmentDetail(
    (await readAppointmentDetail(b.appointmentId))!,
    { userId: b.learner.userId, managesGroupPlan: false },
  );
  const page = deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId: b.learner.userId,
      names: { payer: "you", consultant: "the expert" },
      sponsorOrgName: null,
    }),
    "LEARNER",
    { viewerZone: "UTC" },
  );
  const { vm: pageVm } = mapAppointmentDetail(detail, "consultee", now);
  const listed = await listAppointmentsScoped({
    scope: { kind: "personal" },
    userId: b.learner.userId,
  });
  const orgRow = listed.items.find((a) => a.id === b.appointmentId);
  // Found by its id: the list is ordered by session time, so a booking is not on the first page by being new.
  const staff = (
    await getStaffAppointments({
      scope: { kind: "all" },
      search: b.appointmentId,
    } as Parameters<typeof getStaffAppointments>[0])
  ).appointments.find((a) => a.id === b.appointmentId);
  // The org operator detail's status, from the same read and helpers its page uses.
  const raw = (await readAppointmentDetail(b.appointmentId))!.appointment;
  const orgDetail = orgActorStatus({
    kind: raw.appointmentType,
    status:
      raw.consultation?.status ??
      raw.mentorship?.status ??
      raw.webinar?.status ??
      raw.class?.status ??
      raw.trial?.status ??
      null,
    source:
      raw.consultation?.bookingSource ?? raw.mentorship?.bookingSource ?? null,
    reschedule: null,
    ...orgActorStatusFacts(raw, now),
  });
  const caseRow = await readCaseBooking(b.appointmentId, {
    id: b.learner.userId,
    name: "Learner",
  });
  return {
    learnerList:
      learnerRow && appointmentStatusChip(learnerRow, "consultee").label,
    expertList:
      expertRow && appointmentStatusChip(expertRow, "consultant").label,
    page: page.bookingState.label,
    pageChip: appointmentStatusChip(pageVm, "consultee").label,
    orgList: orgRow && rowStatus(orgRow as unknown as AppointmentRow).label,
    orgDetail: orgDetail?.label,
    staffList: staff && staffStatus(staff).label,
    caseDrawer: caseRow && caseBookingStatus(caseRow)?.label,
    nextAction: page.nextAction.kind,
    lines: {
      learnerList: learnerRow && appointmentStatusLine(learnerRow, "consultee"),
      page: page.bookingState.why,
      staffDrawer: staff && staffStatusLine(staff),
      orgDetail: orgDetail?.line,
    },
    progress: page.sessionProgress,
    timeline: page.timeline.map((step) => step.label),
    learnerProgress: learnerRow?.group,
    parkedRows: {
      learnerList: learnerRow?.occurrences.filter((o) => o.parked).length,
      page: pageVm.occurrences.filter((o) => o.parked).length,
      staffDrawer: (await readBookingOps(b.appointmentId))?.sessions.filter(
        (o) => o.parked,
      ).length,
    },
  };
}

describe("a stored COMPLETED booking with a parked session reads honestly everywhere", () => {
  it("a paid no-join waits on a decision on every list and page, with no Rate", async () => {
    const labels = await labelsEverywhere(
      await parkedConsultation("COMPLETED", "NOBODY_JOINED", true),
    );
    expect(labels).toMatchObject(EVERYWHERE_WAITING);
    // The parked session is not counted completed, and the next step is ops'.
    expect({
      countsCompleted: labels.progress.includes("completed"),
      opsStep: labels.timeline.includes("Our team decides what happened"),
      completedStep: labels.timeline.includes("Completed"),
    }).toEqual({ countsCompleted: false, opsStep: true, completedStep: false });
  });

  it("a live booking whose session ran inconclusive waits too, never Completed", async () => {
    const labels = await labelsEverywhere(
      await parkedConsultation("APPROVED", "INCONCLUSIVE", false),
    );
    expect(labels).toMatchObject(EVERYWHERE_WAITING);
  });

  it("a free no-join completes, so it reads Completed", async () => {
    const labels = await labelsEverywhere(
      await parkedConsultation("COMPLETED", "NOBODY_JOINED", false),
    );
    expect(labels).toMatchObject({
      learnerList: "Completed",
      expertList: "Completed",
      page: "Completed",
      orgList: "Completed",
      orgDetail: "Completed",
      staffList: "Completed",
      caseDrawer: "Completed",
    });
  });
});

const word = "Waiting on a decision";
const EVERYWHERE_WAITING = {
  learnerList: word,
  expertList: word,
  page: word,
  pageChip: word,
  orgList: word,
  orgDetail: word,
  staffList: word,
  caseDrawer: word,
  nextAction: "NONE",
};

describe("a plan with parked sessions", () => {
  it("still running keeps its word everywhere and names the 2 parked sessions", async () => {
    const labels = await labelsEverywhere(await parkedPlan(false));
    expect(labels).toMatchObject({
      learnerList: "Confirmed",
      expertList: "Confirmed",
      page: "Confirmed",
      orgList: "Confirmed",
      orgDetail: "Confirmed",
      staffList: "Confirmed",
    });
    const line = "2 sessions are waiting on a decision.";
    expect(labels.lines.orgDetail).toBe(line);
    expect(labels.lines.learnerList).toBe(line);
    expect(labels.lines.page).toContain(line);
    expect(labels.lines.staffDrawer).toBe(line);
    // Each parked session says so on every surface that lists sessions, and the
    // next steps are the session ahead and ops' decision, never Completed.
    expect({
      learnerProgress: labels.learnerProgress,
      parkedRows: labels.parkedRows,
      nextSession: labels.timeline.includes("Next session"),
      opsStep: labels.timeline.includes("Our team decides 2 sessions"),
      completedStep: labels.timeline.includes("Completed"),
    }).toEqual({
      // The list counts the 4 sessions sold, as the page does; the 2 parked ones are over but not done.
      learnerProgress: { total: 4, completed: 0 },
      parkedRows: { learnerList: 2, page: 2, staffDrawer: 2 },
      nextSession: true,
      opsStep: true,
      completedStep: false,
    });
  });

  it("past its plan end waits on a decision on the lists as on its page", async () => {
    const labels = await labelsEverywhere(await parkedPlan(true));
    expect(labels).toMatchObject({
      learnerList: word,
      expertList: word,
      page: word,
      pageChip: word,
      orgList: word,
      orgDetail: word,
      staffList: word,
    });
  });
});

describe("the staff list's Completed status leaves out a booking waiting on a decision", () => {
  const staffView = async (status: string | null) => {
    const payload = await getStaffAppointments({
      scope: { kind: "all" },
      status,
    });
    return { counts: payload.counts };
  };
  /** Whether the list holds the booking under a status; found by id, since the list is ordered by session time. */
  const lists = async (status: string | null, appointmentId: string) => {
    const payload = await getStaffAppointments({
      scope: { kind: "all" },
      status,
      search: appointmentId,
    });
    return payload.appointments.some((a) => a.id === appointmentId);
  };

  it("lists it under All, not under Completed, and counts it only once it is decided", async () => {
    const before = await staffView(null);
    // Under the Completed status filter, the All tab counts the completed bookings.
    const completedBefore = await staffView("completed");
    const b = await parkedConsultation("COMPLETED", "NOBODY_JOINED", true);
    const all = await staffView(null);
    const completed = await staffView("completed");
    expect(await lists(null, b.appointmentId)).toBe(true);
    expect(all.counts.all).toBe(before.counts.all + 1);
    expect(await lists("completed", b.appointmentId)).toBe(false);
    expect(completed.counts.all).toBe(completedBefore.counts.all);

    // Ops decide the session: the booking is Completed and counted.
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: b.appointmentId },
      data: { completionStatus: "COMPLETED", outcome: "HELD" },
    });
    const decided = await staffView("completed");
    expect(await lists("completed", b.appointmentId)).toBe(true);
    expect(decided.counts.all).toBe(completedBefore.counts.all + 1);
  });
});
