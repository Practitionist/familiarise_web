/**
 * @vitest-environment node
 */

/**
 * Service mail and scoped one-click unsubscribe, end to end over one in-memory
 * preference row: the real recipient loader, the real senders and the real
 * unsubscribe and resubscribe routes, with only Postgres and the outbox faked.
 */

import { beforeEach, expect, it, vi } from "vitest";
type Prefs = Record<string, boolean>;
type Row = {
  id: string;
  email: string | null;
  name: string | null;
  timezone: string | null;
  erasedAt: Date | null;
  prefs: Prefs | null;
};

const store = vi.hoisted(() => new Map<string, Row>());
const mockUpsert = vi.hoisted(() =>
  vi.fn(
    async (args: {
      where: { userId: string };
      update: Prefs;
      create: Prefs & { userId: string };
    }) => {
      const row = store.get(args.where.userId);
      if (!row) throw new Error("no user");
      const { userId: _userId, ...created } = args.create;
      row.prefs = row.prefs
        ? { ...row.prefs, ...args.update }
        : { ...DEFAULT_PREFS, ...created };
      return row.prefs;
    },
  ),
);
const mockFindMany = vi.hoisted(() =>
  vi.fn(async (args: { where: { id: { in: string[] } } }) =>
    args.where.id.in.flatMap((id) => {
      const row = store.get(id);
      return row
        ? [
            {
              ...row,
              notificationPreferences: row.prefs ? { ...row.prefs } : null,
            },
          ]
        : [];
    }),
  ),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (args: never) => mockFindMany(args),
      findUnique: async ({ where }: { where: { email: string } }) =>
        [...store.values()].find((user) => user.email === where.email) ?? null,
    },
    notificationPreference: { upsert: (args: never) => mockUpsert(args) },
  },
}));

type Sent = {
  to: string;
  emailType: string;
  ref: string | undefined;
  headers: Record<string, string> | undefined;
  category: string | null | undefined;
};
const outbox: Sent[] = vi.hoisted(() => []);
const record = vi.hoisted(
  () =>
    (
      message: {
        to: string;
        headers?: Record<string, string>;
        deliveryPolicy?: { category: string | null };
      },
      emailType: string,
      opts?: { entityRef?: string },
    ) =>
      outbox.push({
        to: message.to,
        emailType,
        ref: opts?.entityRef,
        headers: message.headers,
        category: message.deliveryPolicy
          ? message.deliveryPolicy.category
          : undefined,
      }),
);

const mockDelivered = vi.hoisted(
  () => async (message: never, emailType: string, opts: never) => {
    record(message, emailType, opts);
    return { success: true, staged: true };
  },
);

vi.mock("../../lib/email/deliver", async () => ({
  deliver: (...args: [never, string, never]) => mockDelivered(...args),
  deliverUnreported: (...args: [never, string, never]) =>
    mockDelivered(...args),
  stage: async (message: never, emailType: string, opts: never) => {
    record(message, emailType, opts);
    return { id: `row_${outbox.length}`, idempotencyKey: "k" };
  },
  ...(
    await vi.importActual<typeof import("../fixtures/bulk-staging")>(
      "../fixtures/bulk-staging",
    )
  ).bulkStagingVia(
    async (
      message: never,
      emailType: string,
      opts: { tx: unknown; entityRef: string },
    ) => {
      record(message, emailType, opts);
      return { id: `row_${outbox.length}`, idempotencyKey: "k" };
    },
  ),
  attempt: vi.fn(),
  stageRenderFailure: vi.fn(),
}));
vi.mock("../../lib/email/render", () => ({
  renderEmail: vi.fn(async function () {
    return { html: "<p>hi</p>", text: "hi" };
  }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { signToken } from "@/lib/auth/link-signing";
import { renderPaymentSuccessEmail, sendPaymentLinkEmail } from "@/lib/email";
import { renderEmail } from "@/lib/email/render";
import {
  prepareTrialScheduledEmail,
  sendAppointmentReminderEmail,
  stageAppointmentCancelledEmail,
  stageAppointmentCompletedEmails,
  stageClassExitAvailableEmails,
  stageSessionOutcomeEmails,
  stageMentorshipLifecycleEmailOrAbort,
  stageTrialLifecycleEmail,
} from "@/lib/email/senders/booking";
import {
  appointmentReminderEntityRef,
  type ReminderWindowLabel,
} from "@/lib/notifications/reminder-key";
import {
  stageRefundFailedEmail,
  stageRefundProcessedEmail,
} from "@/lib/email/senders/money";
import { whenText } from "@/lib/email/senders/shared";
import prisma from "@/lib/prisma";
import {
  stageBookedEmails,
  type AppointmentForEmails,
} from "@/lib/payments/webhooks/staged-emails";
import { POST as unsubscribe } from "@/app/api/notifications/unsubscribe/route";
import { POST as resubscribe } from "@/app/api/notifications/resubscribe/route";

/** Every switch the email gate reads, on: a user who never changed anything. */
const DEFAULT_PREFS: Prefs = await vi.hoisted(async () => {
  const { EMAIL_PREFERENCE_SELECT } = await import("@/lib/email/preferences");
  return Object.fromEntries(
    Object.keys(EMAIL_PREFERENCE_SELECT).map((key) => [key, true]),
  );
});

const LEARNER = "learner";
const HOST = "host";
const COHOST = "cohost";
const ORG_MEMBER = "member";
const email = (id: string) => `${id}@example.com`;
const startsAt = new Date(Date.now() + 2 * 24 * 3600_000);
const tx = prisma as never;

function addUser(id: string, prefs: Prefs | null = null, erasedAt?: Date) {
  store.set(id, {
    id,
    email: email(id),
    name: id,
    timezone: "Asia/Kolkata",
    erasedAt: erasedAt ?? null,
    prefs: prefs ? { ...DEFAULT_PREFS, ...prefs } : null,
  });
}

const received = (id: string) =>
  outbox.filter((m) => m.to === email(id)).map((m) => m.ref ?? m.emailType);

/** A class with a co-host, read in the shape `APPOINTMENT_FOR_EMAILS_INCLUDE` returns. */
function classAppointment(organizationId: string | null): AppointmentForEmails {
  return {
    id: "apt_1",
    organizationId,
    organization: organizationId ? { name: "Acme" } : null,
    occurrences: [
      { startsAt, endsAt: new Date(startsAt.getTime() + 3600_000) },
    ],
    consultation: null,
    mentorship: null,
    webinar: null,
    trial: null,
    class: {
      classPlan: {
        title: "Deep work",
        expertProfile: { user: { id: HOST, name: "Hannah" } },
        collaborators: [{ expertProfile: { user: { id: COHOST } } }],
      },
    },
  } as unknown as AppointmentForEmails;
}

const booked = (buyer: string, organizationId: string | null = null) =>
  stageBookedEmails(
    tx,
    { userId: buyer, user: { name: buyer } },
    classAppointment(organizationId),
    "CLASS",
  );

const ref = (windowLabel: ReminderWindowLabel) =>
  appointmentReminderEntityRef("occ_1", startsAt, windowLabel);

const reminder = (windowLabel: ReminderWindowLabel, attendee = LEARNER) =>
  sendAppointmentReminderEmail(
    {
      appointmentId: "apt_1",
      occurrenceId: "occ_1",
      userIds: [attendee, HOST, COHOST],
      collaboratorUserIds: [COHOST],
      windowLabel,
      expertUserId: HOST,
      expertName: "Hannah",
      learnerName: attendee,
      planTitle: "Deep work",
      appointmentType: "class",
      startsAt,
      dashboardUrl: "/dashboard",
    },
    5_000,
  );

const paymentLink = (id: string) =>
  sendPaymentLinkEmail({
    email: email(id),
    name: id,
    expertName: "Hannah",
    appointmentType: "consultation",
    amount: 50_000,
    currency: "INR",
    paymentUrl: "https://pay.example/1",
    expiresAt: startsAt,
    paymentId: "pay_1",
  });

const refund = (id: string) =>
  stageRefundProcessedEmail(tx, {
    userId: id,
    paymentId: "pay_2",
    amountPaise: 50_000,
    currency: "INR",
  });

/** The class's host and co-host, with every switch on unless `cohost` says otherwise. */
function addHosts(cohost: Prefs | null = null) {
  addUser(HOST);
  addUser(COHOST, cohost);
}

function linkOf(id: string, ref: string): string {
  const sent = outbox.find((m) => m.to === email(id) && m.ref === ref);
  const header = sent?.headers?.["List-Unsubscribe"];
  if (!header) throw new Error(`no unsubscribe header on ${ref} to ${id}`);
  return header.slice(1, -1);
}

const post = (url: string) =>
  unsubscribe(new NextRequest(url, { method: "POST" }));

beforeEach(() => {
  store.clear();
  outbox.length = 0;
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

it("a learner who one-click unsubscribes from the 1-hour reminder still gets the payment link, the confirmation and the 24-hour reminder", async () => {
  addUser(LEARNER);
  addHosts();
  await reminder("1h");
  const res = await post(linkOf(LEARNER, ref("1h")));
  expect(res.status).toBe(200);
  expect(store.get(LEARNER)?.prefs).toMatchObject({
    emailEnabled: true,
    allNotifications: true,
    appointmentReminders: false,
    paymentNotifications: true,
  });

  outbox.length = 0;
  await paymentLink(LEARNER);
  await booked(LEARNER);
  await reminder("24h");
  await reminder("1h");

  expect(received(LEARNER)).toEqual([
    "payment:pay_1",
    "appointment:apt_1",
    ref("24h"),
  ]);
});

it("service emails to the buyer carry no unsubscribe header and no category", async () => {
  addUser(LEARNER);
  addHosts();
  await paymentLink(LEARNER);
  await booked(LEARNER);
  await reminder("24h");
  await stageAppointmentCancelledEmail(tx, {
    appointmentId: "apt_1",
    userIds: [LEARNER, HOST],
    attendeeUserIds: [LEARNER],
    cancelledBy: "Priya",
    dashboardUrl: "/dashboard",
  });
  await refund(LEARNER);
  const receipt = await renderPaymentSuccessEmail({
    email: email(LEARNER),
    name: LEARNER,
    expertName: "Hannah",
    appointmentType: "class",
    amount: 50_000,
    currency: "INR",
  });

  const toLearner = outbox.filter((m) => m.to === email(LEARNER));
  expect(toLearner.map((m) => m.emailType)).toEqual([
    "PAYMENT_LINK",
    "APPOINTMENT_BOOKED",
    "APPOINTMENT_REMINDER",
    "APPOINTMENT_CANCELLED",
    "REFUND_PROCESSED",
  ]);
  for (const m of [...toLearner, receipt]) {
    expect(m.headers).toBeUndefined();
  }
  expect(toLearner.map((m) => m.category)).toEqual([
    undefined,
    null,
    null,
    null,
    null,
  ]);
  // The host's copy of the cancellation keeps its category and its link.
  const hostCopy = outbox.find(
    (m) => m.to === email(HOST) && m.emailType === "APPOINTMENT_CANCELLED",
  );
  expect(hostCopy?.category).toBe("APPOINTMENTS");
  expect(hostCopy?.headers?.["List-Unsubscribe"]).toContain("c=APPOINTMENTS");
});

it("the 1-hour and 15-minute reminders stay optional for the attendee", async () => {
  addUser(LEARNER, { appointmentReminders: false });
  addHosts();
  await reminder("1h");
  await reminder("15m");
  await reminder("24h");
  expect(received(LEARNER)).toEqual([ref("24h")]);
});

it("a host's and a co-host's copies of the booked notice and the 24-hour reminder keep their link and obey their category", async () => {
  addUser(LEARNER);
  addHosts({ appointmentReminders: false });
  await booked(LEARNER);
  await reminder("24h");

  expect(received(COHOST)).toEqual([]);
  const hostMail = outbox.filter((m) => m.to === email(HOST));
  expect(hostMail.map((m) => m.emailType)).toEqual([
    "APPOINTMENT_BOOKED",
    "APPOINTMENT_REMINDER",
  ]);
  for (const m of hostMail) {
    expect(m.category).toBe("APPOINTMENTS");
    expect(m.headers?.["List-Unsubscribe"]).toContain("c=APPOINTMENTS");
  }
});

it("an organisation-funded booking: the attending member always gets the confirmation and the day-before reminder", async () => {
  addUser(ORG_MEMBER, { emailEnabled: false, allNotifications: false });
  addUser(HOST, { appointmentReminders: false });
  addUser(COHOST);
  await booked(ORG_MEMBER, "org_1");
  await reminder("24h", ORG_MEMBER);
  expect(received(ORG_MEMBER)).toEqual(["appointment:apt_1", ref("24h")]);
  expect(received(HOST)).toEqual([]);
});

it("a token for one category cannot switch off another", async () => {
  addUser(LEARNER);
  addHosts();
  await reminder("1h");
  const url = new URL(linkOf(LEARNER, ref("1h")));
  url.searchParams.set("c", "PAYMENTS");
  const res = await post(url.toString());
  expect(res.status).toBe(400);
  expect(mockUpsert).not.toHaveBeenCalled();
});

it("a link without a category, sent before this change, changes nothing", async () => {
  addUser(LEARNER);
  const legacy = `http://localhost:3000/api/notifications/unsubscribe?u=${LEARNER}&t=${signToken("email-unsubscribe", LEARNER, 0)}`;
  const res = await post(legacy);
  expect(res.status).toBe(400);
  expect(mockUpsert).not.toHaveBeenCalled();
  const page = await unsubscribe(
    new NextRequest(legacy, {
      method: "POST",
      headers: { accept: "text/html" },
    }),
  );
  expect(page.headers.get("location")).toContain("/email/unsubscribe?old=1");
});

it("an erased user still receives nothing, service mail included", async () => {
  addUser(LEARNER, null, new Date());
  addHosts();
  await paymentLink(LEARNER);
  outbox.length = 0;
  await booked(LEARNER);
  await reminder("24h");
  await refund(LEARNER);
  expect(received(LEARNER)).toEqual([]);
});

it("resubscribe restores only that category", async () => {
  addUser(LEARNER, {
    appointmentReminders: false,
    paymentNotifications: false,
  });
  addHosts();
  store.get(LEARNER)!.prefs!.appointmentReminders = true;
  await reminder("1h");
  store.get(LEARNER)!.prefs!.appointmentReminders = false;
  const url = linkOf(LEARNER, ref("1h")).replace(
    "/unsubscribe?",
    "/resubscribe?",
  );
  const res = await resubscribe(
    new NextRequest(url, {
      method: "POST",
      headers: { origin: new URL(url).origin },
    }),
  );
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toContain("resubscribed=1");
  expect(store.get(LEARNER)?.prefs).toMatchObject({
    appointmentReminders: true,
    paymentNotifications: false,
    emailEnabled: true,
  });
});

it("an existing required notice is still required for the party who did not act", async () => {
  addUser(LEARNER, { emailEnabled: false });
  addUser(HOST, { emailEnabled: false });
  await stageAppointmentCancelledEmail(tx, {
    appointmentId: "apt_1",
    userIds: [HOST],
    attendeeUserIds: [],
    requiredFor: [HOST],
    cancelledBy: "Familiarise",
    dashboardUrl: "/dashboard",
  });
  const toHost = outbox.filter((m) => m.to === email(HOST));
  expect(toHost).toHaveLength(1);
  expect(toHost[0].category).toBeNull();
  expect(toHost[0].headers).toBeUndefined();
});

const plan = { planTitle: "Deep work", dashboardUrl: "/dashboard" };

/** Each family that joined the service set, sent to the learner and, where it has one, a host's copy. */
const JOINED: [string, () => Promise<unknown>, boolean][] = [
  [
    "TRIAL_SESSION_SCHEDULED",
    async () => {
      const prepared = await prepareTrialScheduledEmail({
        ...plan,
        trialId: "trial_1",
        learnerUserId: LEARNER,
        expertUserId: HOST,
        learnerName: LEARNER,
        expertName: HOST,
        startsAt,
        awaitingPayment: false,
      });
      for (const m of prepared.messages) record(m, prepared.emailType);
    },
    true,
  ],
  ...(["TRIAL_CANCELLED", "TRIAL_COMPLETED"] as const).map(
    (kind): [string, () => Promise<unknown>, boolean] => [
      kind,
      () =>
        stageTrialLifecycleEmail(tx, {
          ...plan,
          trialId: "trial_1",
          kind,
          userIds: [LEARNER, HOST],
          attendeeUserIds: [LEARNER],
        }),
      true,
    ],
  ),
  ...(["MENTORSHIP_STARTED", "MENTORSHIP_RENEWED"] as const).map(
    (kind): [string, () => Promise<unknown>, boolean] => [
      kind,
      () =>
        stageMentorshipLifecycleEmailOrAbort(tx, {
          ...plan,
          mentorshipId: "sub_1",
          kind,
          userIds: [LEARNER],
        }),
      false,
    ],
  ),
  [
    "CLASS_SESSION_EXIT_AVAILABLE",
    () =>
      stageClassExitAvailableEmails(tx, {
        ...plan,
        appointmentId: "apt_1",
        userIds: [LEARNER],
      }),
    false,
  ],
  [
    "CLASS_SESSION_MISSED_RECORDING",
    () =>
      stageSessionOutcomeEmails(tx, {
        ...plan,
        appointmentId: "apt_1",
        outcome: "MISSED_RECORDING",
        userIds: [LEARNER],
      }),
    false,
  ],
  [
    "CLASS_SESSION_COMPLETED",
    () =>
      stageAppointmentCompletedEmails(tx, {
        ...plan,
        appointmentId: "apt_1",
        userIds: [HOST, LEARNER],
        attendeeUserIds: [LEARNER],
      }),
    true,
  ],
  [
    "REFUND_FAILED",
    () =>
      stageRefundFailedEmail(tx, {
        userId: LEARNER,
        paymentId: "pay_3",
        amountPaise: 50_000,
        currency: "INR",
      }),
    false,
  ],
];

it.each(JOINED)(
  "%s always reaches its own person with no link; a host's copy keeps its switch",
  async (emailType, send, hostCopy) => {
    addUser(LEARNER, { allNotifications: false, emailEnabled: false });
    addUser(HOST);
    await send();
    const mine = outbox.filter((m) => m.to === email(LEARNER));
    expect(mine.map((m) => [m.emailType, m.category, m.headers])).toEqual([
      [emailType, null, undefined],
    ]);
    const hosts = outbox.filter((m) => m.to === email(HOST));
    expect(
      hosts.map(
        (m) => m.category !== null && !!m.headers?.["List-Unsubscribe"],
      ),
    ).toEqual(hostCopy ? [true] : []);
  },
);

it("the payment link's deadline is written in the learner's own time zone", async () => {
  addUser(LEARNER);
  const learner = store.get(LEARNER);
  if (learner) learner.timezone = "America/New_York";
  await paymentLink(LEARNER);
  const element = vi.mocked(renderEmail).mock.lastCall?.[0] as {
    props: { children?: unknown };
  };
  const words = JSON.stringify(element, (key, value) =>
    key === "_owner" || key === "_store" ? undefined : value,
  );
  expect(words).toContain(whenText(startsAt, "America/New_York"));
});

it("a cancelled plan's email is about the plan, not its first session", async () => {
  addUser(LEARNER);
  const sessions = [startsAt, new Date(startsAt.getTime() + 7 * 86_400_000)];
  await stageAppointmentCancelledEmail(tx, {
    appointmentId: "appt_plan",
    userIds: [LEARNER],
    attendeeUserIds: [LEARNER],
    plan: { kind: "mentorship", title: "Deep work", sessions },
    startsAt: null,
    cancelledBy: "Ravi",
    dashboardUrl: "/dashboard",
  });
  const element = vi.mocked(renderEmail).mock.lastCall?.[0] as {
    props: { plan: { sessionTexts: string[] } };
  };
  expect(element.props.plan.sessionTexts).toEqual(
    sessions.map((at) => whenText(at, "Asia/Kolkata")),
  );
});
