/**
 * @vitest-environment node
 */

/** Reminder fanout, staged-email replay, and required lease admission. */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const slotFindMany = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [
    {
      id: "slot-1",
      startsAt: new Date(Date.now() + 60 * 60_000),
      appointment: {
        id: "appt-1",
        organizationId: null as string | null,
        participants: [{ userId: "u-attendee" }],
        consultation: null,
        mentorship: null,
        class: null,
        webinar: {
          id: "web-1",
          webinarPlanId: "wp-1",
          webinarPlan: {
            title: "W",
            expertProfile: { userId: "u-host", user: { name: "Host" } },
          },
        },
      },
    },
  ]),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: {
      findMany: (...a: unknown[]) => slotFindMany(...a),
      findFirst: vi.fn(async function () {
        return { id: "slot-1" };
      }),
    },
    collaborator: {
      findMany: vi.fn(async () => [{ expertProfile: { userId: "u-cohost" } }]),
    },
    // The staged-email set the sweep reads back before it sends anything. It is
    // read INSIDE the per-window scan, ahead of the bell, so a mock without
    // this model throws there and no recipient is ever reached — which is how
    // this file failed while the sweep was being reordered.
    emailOutbox: { findMany: vi.fn(async () => []) },
    // No seat was sold, so no host is due a summary.
    bookingStatusHistory: { findMany: vi.fn(async () => []) },
    class: { findMany: vi.fn(async () => []) },
    $disconnect: vi.fn(),
  },
}));
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: {
    // Reminder delivery must work without a Redis claim.
    set: vi.fn(async () => {
      throw new Error("the reminder sweep must not depend on Redis");
    }),
    del: vi.fn(async () => undefined),
  },
}));
vi.mock("../../lib/novu/service", () => ({
  notifyAppointmentReminder: vi.fn(async () => undefined),
  notifyEventSeatsSold: vi.fn(async () => undefined),
}));
/** The refs the email twin staged, so a second run reads back what the first wrote. */
const mockStagedRefs: string[] = vi.hoisted(() => []);
/**
 * The email twin has its own suite; its sender is stubbed here, and each send
 * records the `entityRef` the real reminder spec stages under.
 */
vi.mock("../../lib/email", async () => {
  const booking = await vi.importActual<
    typeof import("../../lib/email/senders/booking")
  >("../../lib/email/senders/booking");
  return {
    APPOINTMENT_REMINDER_EMAIL_TYPE: booking.APPOINTMENT_REMINDER_EMAIL_TYPE,
    EMAIL_BUDGET_MS: { JOB: 1 },
    sendAppointmentReminderEmail: vi.fn(
      async (args: Parameters<typeof booking.reminderSpec>[0]) => {
        mockStagedRefs.push(booking.reminderSpec(args).entityRef);
        return { sent: 1, skipped: 0, failed: 0 };
      },
    ),
  };
});
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: vi.fn(
    (_name: string, _opts: unknown, fn: () => Promise<unknown>) => fn(),
  ),
}));

import prisma from "../../lib/prisma";
import redis from "../../lib/redis";
import { withCronLock } from "../../lib/cron/with-cron-lock";
import { CronLockUnavailableError } from "../../lib/cron/cron-lock-errors";
import { sendAppointmentReminderEmail } from "../../lib/email";
import { notifyAppointmentReminder } from "@/lib/novu/service";
import {
  REMINDER_WINDOWS,
  sendAppointmentReminders,
} from "@/scripts/appointments/send-appointment-reminders";
import { paidParticipant } from "@/lib/booking/participants";
import { TARGET_EVERY_MINUTES } from "@/lib/cron/schedule";
import { appointmentReminderEntityRef } from "@/lib/notifications/reminder-key";
import { SWEEP_START_DEADLINE_MS } from "@/lib/cron/run-deadline";

const bell = notifyAppointmentReminder as Mock;
const redisSet = (redis as unknown as { set: Mock }).set;
const redisDel = (redis as unknown as { del: Mock }).del;
const stagedEmails = (prisma as unknown as { emailOutbox: { findMany: Mock } })
  .emailOutbox;

/** The cohort read as Postgres answers it: window bounds, staged `NOT` pairs (id and start second), the run's seen ids, `take`. */
function serveCohort<T extends { id: string; startsAt: Date }>(sessions: T[]) {
  return async (...args: unknown[]): Promise<T[]> => {
    const { where, take } = args[0] as {
      where: {
        id?: { notIn: string[] };
        NOT?: Array<{ id: string; startsAt: { gte: Date; lt: Date } }>;
        startsAt: { gte: Date; lte: Date };
      };
      take: number;
    };
    const staged = (s: T) =>
      (where.NOT ?? []).some(
        (n) =>
          n.id === s.id &&
          s.startsAt >= n.startsAt.gte &&
          s.startsAt < n.startsAt.lt,
      );
    return sessions
      .filter((s) => s.startsAt >= where.startsAt.gte)
      .filter((s) => s.startsAt <= where.startsAt.lte)
      .filter((s) => !staged(s))
      .filter((s) => !where.id?.notIn.includes(s.id))
      .slice(0, take);
  };
}

/** `count` sessions an hour out, so only the 1h window reads them. */
async function sessionsInOneHourWindow(count: number) {
  const [template] = await slotFindMany();
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    id: `slot-${i}`,
    appointment: { ...template.appointment, id: `appt-${i}` },
  }));
}

beforeEach(() => {
  // `clearMocks` clears call RECORDS, not implementations, so a resolved value
  // set inside one case is inherited by the next case in this file. The empty
  // staged-set is therefore re-pinned here rather than left in the factory.
  stagedEmails.findMany.mockResolvedValue([]);
  vi.mocked(withCronLock, { deep: true }).mockImplementation(
    (_name, _opts, fn) => fn({ signal: new AbortController().signal }),
  );
});

it("reminds the attendee, the host and the accepted collaborator of a webinar", async () => {
  await sendAppointmentReminders();

  const recipients = bell.mock.calls[0][0];
  expect(recipients).toEqual(
    expect.arrayContaining(["u-attendee", "u-host", "u-cohost"]),
  );
  expect(recipients).toHaveLength(3);
});

it("sends the reminder without depending on Redis", async () => {
  // Redis availability must not decide whether an admitted run delivers.
  const result = await sendAppointmentReminders();

  expect(redisSet).not.toHaveBeenCalled();
  expect(redisDel).not.toHaveBeenCalled();
  // The mocked cohort returns the slot for every window, so the sweep rings
  // once per window. What matters is that it rang at all, and that the run
  // counted the send instead of dropping it.
  expect(bell).toHaveBeenCalledTimes(3);
  expect(result.reminders1h).toBe(1);
  expect(result.reminders24h).toBe(1);
  expect(result.reminders15m).toBe(1);
  expect(result.success).toBe(true);
});

it("skips the window whose email is already staged and still sends the other", async () => {
  // The dedupe key is per session, start time AND window, so a staged 24h row
  // suppresses exactly one send: the 1h and 15m windows are still owed.
  const [slot] = await slotFindMany();
  stagedEmails.findMany.mockResolvedValue([
    { entityRef: appointmentReminderEntityRef(slot.id, slot.startsAt, "24h") },
  ]);

  await sendAppointmentReminders();

  expect(bell).toHaveBeenCalledTimes(2);
  expect(bell.mock.calls[0][0]).toEqual(
    expect.arrayContaining(["u-attendee", "u-host", "u-cohost"]),
  );
});

it("skips staged sessions in the cohort read, so a full window still reaches its tail", async () => {
  const window = await sessionsInOneHourWindow(30);
  const original = slotFindMany.getMockImplementation()!;
  slotFindMany.mockImplementation(serveCohort(window));
  stagedEmails.findMany.mockResolvedValue(
    window.slice(0, 25).map((s) => ({
      entityRef: appointmentReminderEntityRef(s.id, s.startsAt, "1h"),
    })),
  );

  await sendAppointmentReminders();
  slotFindMany.mockImplementation(original);

  expect(bell).toHaveBeenCalledTimes(5);
});

it("pages a window holding more sessions than one page until every reminder is staged", async () => {
  const original = slotFindMany.getMockImplementation()!;
  // No staged row is read back here, so only the run's own id exclusion moves the page on.
  slotFindMany.mockImplementation(
    serveCohort(await sessionsInOneHourWindow(60)),
  );

  const result = await sendAppointmentReminders({ pageSize: 25 });
  slotFindMany.mockImplementation(original);

  expect(result).toMatchObject({ success: true, reminders1h: 60 });
  expect(bell).toHaveBeenCalledTimes(60);
  const reminded = bell.mock.calls.map(([, , key]) => key);
  expect(new Set(reminded).size).toBe(60);
});

it("starts no session once the start deadline has passed", async () => {
  const original = slotFindMany.getMockImplementation()!;
  slotFindMany.mockImplementation(
    serveCohort(await sessionsInOneHourWindow(60)),
  );
  const startedAt = Date.now();
  let clock = startedAt;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  // The first session's bell outlasts the whole start budget.
  bell.mockImplementationOnce(async () => {
    clock += SWEEP_START_DEADLINE_MS;
  });

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await sendAppointmentReminders({ pageSize: 25, startedAt });
  now.mockRestore();
  slotFindMany.mockImplementation(original);
  const unfinished = warn.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes("appointment_reminders_window_unfinished"));
  warn.mockRestore();

  expect(bell).toHaveBeenCalledTimes(1);
  expect(result.reminders1h).toBe(1);
  // The 1h window is the one left unfinished, and it says so once.
  expect(unfinished).toHaveLength(1);
  expect(unfinished[0]).toContain('"window":"1h"');
});

it("refuses overlapping runs without a database lease and retries after recovery", async () => {
  vi.mocked(withCronLock, { deep: true }).mockImplementation(
    (name, opts, fn) =>
      opts.failMode === "closed"
        ? Promise.reject(new CronLockUnavailableError(name))
        : fn({ signal: new AbortController().signal }),
  );

  const results = await Promise.allSettled([
    sendAppointmentReminders(),
    sendAppointmentReminders(),
  ]);

  expect(results).toEqual([
    { status: "rejected", reason: expect.any(CronLockUnavailableError) },
    { status: "rejected", reason: expect.any(CronLockUnavailableError) },
  ]);
  expect(bell).not.toHaveBeenCalled();
  expect(sendAppointmentReminderEmail).not.toHaveBeenCalled();

  vi.mocked(withCronLock, { deep: true }).mockImplementation(
    (_name, _opts, fn) => fn({ signal: new AbortController().signal }),
  );
  await expect(sendAppointmentReminders()).resolves.toMatchObject({
    success: true,
    reminders1h: 1,
    reminders24h: 1,
  });
});

it("reminds paid seats only, in windows the job's cadence always reaches", async () => {
  await sendAppointmentReminders();

  const { include } = slotFindMany.mock.calls[0][0] as {
    include: { appointment: { include: { participants: { where: unknown } } } };
  };
  expect(include.appointment.include.participants.where).toEqual(
    paidParticipant(),
  );
  // One cadence plus a tick up to a minute late; staged rows dedupe a second hit.
  const cadenceMs =
    (TARGET_EVERY_MINUTES["appointment-reminders"] ?? 5) * 60_000;
  expect(REMINDER_WINDOWS.map((w) => w.label)).toEqual(["24h", "1h", "15m"]);
  for (const w of REMINDER_WINDOWS) {
    expect(w.maxMs - w.minMs).toBeGreaterThanOrEqual(cadenceMs + 60_000);
  }
  const [, oneHour, fifteen] = REMINDER_WINDOWS;
  expect(fifteen.minMs).toBeGreaterThan(0);
  expect(fifteen.maxMs).toBeLessThan(oneHour.minMs);
});

it("links every party's reminder to the booking itself, an organisation's included", async () => {
  const usual = slotFindMany.getMockImplementation()!;
  slotFindMany.mockImplementation(async (...a: unknown[]) =>
    (await usual(...a)).map((slot) => ({
      ...slot,
      appointment: { ...slot.appointment, organizationId: "org-1" },
    })),
  );
  try {
    await sendAppointmentReminders();
  } finally {
    slotFindMany.mockImplementation(usual);
  }
  expect(sendAppointmentReminderEmail).toHaveBeenCalledWith(
    expect.objectContaining({
      dashboardUrl: expect.stringMatching(
        /\/dashboard\/go\/auto\/appointments\/appt-1$/,
      ),
    }),
    expect.anything(),
  );
});

describe("a moved session", () => {
  /** The outbox as the sweep reads it: every ref an earlier run staged. */
  function readStagedRefs() {
    stagedEmails.findMany.mockImplementation(
      async ({
        where,
      }: {
        where: { entityRef: { in?: string[]; startsWith?: string } };
      }) =>
        mockStagedRefs
          .filter((ref) =>
            where.entityRef.in
              ? where.entityRef.in.includes(ref)
              : ref.startsWith(where.entityRef.startsWith ?? ""),
          )
          .map((entityRef) => ({ entityRef })),
    );
  }
  let original: NonNullable<
    ReturnType<typeof slotFindMany.getMockImplementation>
  >;
  let template: Awaited<ReturnType<typeof slotFindMany>>[number];
  /** One sweep with the session at `startsAt`, served through the cohort filter. */
  async function runAt(startsAt: Date) {
    slotFindMany.mockImplementation(serveCohort([{ ...template, startsAt }]));
    await sendAppointmentReminders();
  }

  beforeEach(async () => {
    [template] = await slotFindMany();
    original = slotFindMany.getMockImplementation()!;
    mockStagedRefs.length = 0;
    readStagedRefs();
  });
  afterEach(() => {
    slotFindMany.mockImplementation(original);
  });

  it("reminds the attendee, the host and the co-host again for the new time", async () => {
    // Both times sit in the 1h window only, so each run rings once.
    await runAt(new Date(Date.now() + 50 * 60_000));
    expect(bell).toHaveBeenCalledTimes(1);
    bell.mockClear();

    await runAt(new Date(Date.now() + 70 * 60_000));

    expect(bell).toHaveBeenCalledTimes(1);
    expect(bell.mock.calls[0][0]).toEqual(
      expect.arrayContaining(["u-attendee", "u-host", "u-cohost"]),
    );
  });

  it("still sends one reminder per window while the time is unchanged", async () => {
    const startsAt = new Date(Date.now() + 50 * 60_000);
    await runAt(startsAt);
    bell.mockClear();

    await runAt(startsAt);

    expect(bell).not.toHaveBeenCalled();
  });

  it("keys the bell and the email on the same start instant", async () => {
    const startsAt = new Date(Date.now() + 50 * 60_000);
    await runAt(startsAt);

    const bellKeys = bell.mock.calls.map((call) => call[2] as string);
    const seconds = String(Math.floor(startsAt.getTime() / 1000));
    for (const key of bellKeys) expect(key.split(":")).toContain(seconds);
    expect(mockStagedRefs.sort()).toEqual(
      bellKeys.map((key) => `occurrence:${key}`).sort(),
    );
  });
});

it("reminds the class's paid seats, host and co-host of an extra session", async () => {
  const [template] = await slotFindMany();
  const extra = {
    ...template,
    appointment: {
      ...template.appointment,
      id: "extra-1",
      // The seat copies on the extra itself decide nothing.
      participants: [{ userId: "u-copy" }],
      webinar: null,
      extraOf: {
        participants: [{ userId: "u-attendee" }],
        mentorship: null,
        class: {
          classPlanId: "cp-1",
          classPlan: {
            title: "Algebra",
            expertProfile: { userId: "u-host", user: { name: "Host" } },
          },
        },
      },
    },
  };
  const read = slotFindMany as unknown as Mock;
  const original = read.getMockImplementation()!;
  read.mockImplementation(async () => [extra]);
  await sendAppointmentReminders();
  read.mockImplementation(original);

  const [recipients, payload] = bell.mock.calls[0];
  expect([...recipients].sort()).toEqual(["u-attendee", "u-cohost", "u-host"]);
  expect(payload).toMatchObject({
    appointmentId: "extra-1",
    planTitle: "Algebra",
  });
});
