/**
 * A reminder names one start time: a move that commits while the sweep runs stages nothing for
 * the old time, an unchanged session stages once, and a pending reminder for a superseded start
 * is skipped instead of sent.
 */
import { afterEach, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";

const novuTrigger = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger: novuTrigger, triggerBulk: novuTrigger }),
}));
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).renderedEmailMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);

import { sendAppointmentReminders } from "../../../scripts/appointments/send-appointment-reminders";
import { attemptTrigger } from "../../../lib/novu/outbox";
import {
  runEmailRetryTick,
  type FailedEmailStore,
} from "../../../jobs/email/retry-failed-emails";

const MINUTE = 60_000;

/** A confirmed 1:1 session inside the 1h reminder window. */
async function sessionIn(minutes: number) {
  const startsAt = new Date(Date.now() + minutes * MINUTE);
  const buyer = await seedConsultee();
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  return { occurrenceId: booking.occurrenceId, buyerId: buyer.userId };
}

const moveTo = (occurrenceId: string, minutes: number) =>
  prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { startsAt: new Date(Date.now() + minutes * MINUTE) },
  });

/** The reminder rows staged for one session, by the start second their ref names. */
async function remindersOf(occurrenceId: string) {
  const ref = { startsWith: `occurrence:${occurrenceId}:` };
  const [emails, bells] = await Promise.all([
    prisma.emailOutbox.findMany({
      where: { emailType: "APPOINTMENT_REMINDER", entityRef: ref },
    }),
    prisma.notificationOutbox.findMany({
      where: { workflowId: "appointment-reminder", entityRef: ref },
    }),
  ]);
  return { emails, bells };
}

const sweep = () => sendAppointmentReminders({ pageSize: 500 });

afterEach(() => vi.restoreAllMocks());

it("stages nothing for the old time when the session moves after the sweep read it", async () => {
  const { occurrenceId, buyerId } = await sessionIn(60);
  // The window's recipient read sits between its cohort read and the staging commit.
  const findMany = prisma.user.findMany.bind(prisma.user);
  let moved = false;
  vi.spyOn(prisma.user, "findMany").mockImplementation((async (
    args: Parameters<typeof findMany>[0],
  ) => {
    if (!moved && JSON.stringify(args?.where ?? {}).includes(buyerId)) {
      moved = true;
      await moveTo(occurrenceId, 66);
    }
    return findMany(args);
  }) as unknown as typeof prisma.user.findMany);

  await sweep();

  expect(moved).toBe(true);
  const { emails, bells } = await remindersOf(occurrenceId);
  expect(emails).toEqual([]);
  expect(bells).toEqual([]);
});

it("stages an unchanged session's reminder once across two sweeps", async () => {
  const { occurrenceId } = await sessionIn(60);

  await sweep();
  const first = await remindersOf(occurrenceId);
  await sweep();
  const second = await remindersOf(occurrenceId);

  expect(first.bells).toHaveLength(1);
  expect(first.emails.length).toBeGreaterThan(0);
  expect(second.bells.map((b) => b.id)).toEqual(first.bells.map((b) => b.id));
  expect(second.emails.map((e) => e.id).sort()).toEqual(
    first.emails.map((e) => e.id).sort(),
  );
});

it("skips a pending reminder whose session has since moved, by bell and by email", async () => {
  const { occurrenceId } = await sessionIn(60);
  await sweep();
  await moveTo(occurrenceId, 66);
  const { emails, bells } = await remindersOf(occurrenceId);
  // Both wait for a retry, as after a provider outage.
  await prisma.emailOutbox.updateMany({
    where: { id: { in: emails.map((e) => e.id) } },
    data: { status: "PENDING", nextRetryAt: new Date(0) },
  });
  const [pendingBell] = await prisma.notificationOutbox.updateManyAndReturn({
    where: { id: bells[0].id },
    data: { status: "PENDING", firstAttemptAt: null, sentAt: null },
  });
  novuTrigger.mockClear();
  const send = vi.fn();

  const bell = await attemptTrigger(pendingBell, { relay: true });
  await runEmailRetryTick({
    prisma: prisma as unknown as FailedEmailStore,
    resend: { emails: { send }, batch: { send } },
  });

  expect(bell).toMatchObject({
    outcome: "DEAD_LETTER",
    deadLetterReason: "policy:reminder_superseded",
  });
  expect(novuTrigger).not.toHaveBeenCalled();
  const after = await remindersOf(occurrenceId);
  expect(after.emails.map((e) => [e.status, e.lastError])).toEqual(
    emails.map(() => ["DEAD_LETTER", "policy:reminder_superseded"]),
  );
  // The fake sender may see other suites' due rows; none of ours reaches it.
  expect(
    send.mock.calls.filter((call) =>
      emails.some((e) => JSON.stringify(call).includes(e.recipient)),
    ),
  ).toEqual([]);
});

it("drops a pending reminder once its session has started, moved or not, and still skips a moved one before then", async () => {
  const unchanged = await sessionIn(60);
  const moved = await sessionIn(60);
  await sweep();
  await moveTo(moved.occurrenceId, 66);
  const pending = async (occurrenceId: string) => {
    const { bells } = await remindersOf(occurrenceId);
    const [row] = await prisma.notificationOutbox.updateManyAndReturn({
      where: { id: bells[0].id },
      data: { status: "PENDING", firstAttemptAt: null, sentAt: null },
    });
    return row;
  };
  novuTrigger.mockClear();
  const afterStart = () => Date.now() + 61 * MINUTE;

  expect(
    await attemptTrigger(await pending(unchanged.occurrenceId), {
      relay: true,
      now: afterStart,
    }),
  ).toMatchObject({
    deadLetterReason: "expired:session_started",
  });
  const movedBell = await pending(moved.occurrenceId);
  expect(await attemptTrigger(movedBell, { relay: true })).toMatchObject({
    deadLetterReason: "policy:reminder_superseded",
  });
  expect(novuTrigger).not.toHaveBeenCalled();
});
