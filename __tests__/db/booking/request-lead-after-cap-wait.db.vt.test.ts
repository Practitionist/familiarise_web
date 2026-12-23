/**
 * A priced request or trial that passes the two-hour lead early and then waits
 * for a lock (the expert's request-cap lock, a row its standing read or its
 * inserts' foreign keys need) is decided again once every wait is over: past
 * the lead by then, it is refused and nothing is held or minted.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "./harness-request-doors.vt";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedConsultee,
  seedHost,
  type SeededConsultee,
  type SeededHost,
} from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";
import { sessionUser } from "./harness-edges.vt";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => {
    const id = `order_${globalThis.crypto.randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));

import { createPaymentIntent } from "../../../lib/payments/index";
import { POST as requestTrial } from "../../../app/api/trials/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { learnerSeat } from "../seed";

/** Only the application's clock is moved; timers and the database's clock stay real. */
const ONLY_DATE: Parameters<typeof jest.useFakeTimers>[0] = {
  toNotFake: [
    "hrtime",
    "nextTick",
    "performance",
    "queueMicrotask",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "requestIdleCallback",
    "cancelIdleCallback",
    "setImmediate",
    "clearImmediate",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
  ],
};

afterEach(() => {
  vi.useRealTimers();
});

/** The rows a request touches: the expert, the plan it is for, the learner, and the organisation it is tagged with. */
type Parties = {
  expertProfileId: string;
  plan: { table: "ConsultationPlan" | "MentorshipPlan"; id: string };
  learner: { userId: string; learnerProfileId: string };
  organizationId: string | null;
};

/** A lock a second connection holds, and how it lets go. */
type Hold = {
  take: (holder: Client, parties: Parties) => Promise<unknown>;
  release: (holder: Client, parties: Parties) => Promise<unknown>;
  /** The request is tagged with an organisation the learner belongs to. */
  sponsored?: true;
};

const capKey = (parties: Parties) => [`request-cap:${parties.expertProfileId}`];

/** A row lock taken by `sql` in an open transaction, and let go by `end`. */
const rowHold = (
  sql: string,
  param: (parties: Parties) => string,
  end: "COMMIT" | "ROLLBACK",
): Hold => ({
  take: async (holder, parties) => {
    await holder.query("BEGIN");
    await holder.query(sql, [param(parties)]);
  },
  release: (holder) => holder.query(end),
});

/**
 * Each lock a request can wait on before its hold is written: the cap lock,
 * the expert's profile row its standing read shares, the plan row a materials
 * write locks, a learner's profile or account delete that is rolled back, and
 * the tagged organisation's row while a settings save renames its slug.
 */
const HOLDS: [string, Hold][] = [
  [
    "the request-cap lock",
    {
      take: (holder, parties) =>
        holder.query(
          "SELECT pg_advisory_lock(hashtextextended($1, 42))",
          capKey(parties),
        ),
      release: (holder, parties) =>
        holder.query(
          "SELECT pg_advisory_unlock(hashtextextended($1, 42))",
          capKey(parties),
        ),
    },
  ],
  [
    "the expert's profile row",
    rowHold(
      'SELECT "id" FROM "ExpertProfile" WHERE "id" = $1 FOR UPDATE',
      (parties) => parties.expertProfileId,
      "COMMIT",
    ),
  ],
  [
    "the plan row a materials write locks",
    {
      take: async (holder, parties) => {
        await holder.query("BEGIN");
        await holder.query(
          `SELECT 1 FROM "${parties.plan.table}" WHERE id = $1 FOR UPDATE`,
          [parties.plan.id],
        );
      },
      release: (holder) => holder.query("COMMIT"),
    },
  ],
  [
    "a learner profile delete that rolls back",
    rowHold(
      'DELETE FROM "LearnerProfile" WHERE "id" = $1',
      (parties) => parties.learner.learnerProfileId,
      "ROLLBACK",
    ),
  ],
  [
    "a learner account delete that rolls back",
    rowHold(
      'DELETE FROM "User" WHERE "id" = $1',
      (parties) => parties.learner.userId,
      "ROLLBACK",
    ),
  ],
  [
    "its organisation's row while a settings save renames the slug",
    {
      ...rowHold(
        `UPDATE "Organization" SET "slug" = "slug" || '-renamed' WHERE "id" = $1`,
        (parties) => parties.organizationId ?? "",
        "COMMIT",
      ),
      sponsored: true,
    },
  ],
];

/** An ACTIVE sponsoring organisation with `userId` an ACTIVE learner in it. */
async function seedSponsor(userId: string): Promise<string> {
  const org = await prisma.organization.create({
    data: {
      name: "Sponsor org",
      slug: `sponsor-${randomUUID()}`,
      status: "ACTIVE",
    },
  });
  await prisma.orgMembership.create({
    data: {
      userId,
      organizationId: org.id,
      role: "MEMBER",
      ...(await learnerSeat(userId)),
    },
  });
  return org.id;
}

/**
 * Holds `hold` on a second connection while `send` runs, until the request's
 * backend is seen waiting behind it; then moves the application clock to
 * `grantedAt` and lets go.
 */
async function sendBehind<T>(
  hold: Hold,
  parties: Parties,
  grantedAt: Date,
  send: () => Promise<T>,
): Promise<T> {
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await hold.take(holder, parties);
    const sent = send();
    let waiting = false;
    for (let i = 0; i < 1_000 && !waiting; i += 1) {
      const { rows } = await holder.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting`);
      waiting = rows[0]?.waiting === true;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    vi.setSystemTime(grantedAt);
    await hold.release(holder, parties);
    return await sent;
  } finally {
    await holder.end();
  }
}

/** A noon session, and the clock two hours and one second before and after its lead edge. */
function noonAndClocks() {
  const startsAt = futureAt(3, 12);
  return {
    startsAt,
    early: new Date(startsAt.getTime() - 2 * HOUR_MS - 1_000),
    granted: new Date(startsAt.getTime() - 2 * HOUR_MS + 1_000),
  };
}

/** Bells and emails staged for either party. */
async function stagedNotices(userIds: string[]) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.count({
      where: { recipients: { hasSome: userIds } },
    }),
    prisma.emailOutbox.count({ where: { deliveryUserId: { in: userIds } } }),
  ]);
  return bells + emails;
}

const heldOccurrences = (host: SeededHost) =>
  prisma.appointmentOccurrence.count({
    where: { expertProfileId: host.expertProfileId },
  });

describe("a priced 1:1 request that waits", () => {
  it.each(HOLDS)(
    "for %s is refused as too soon when it is granted past the lead",
    async (_lock, hold) => {
      const host = await seedHost();
      await publishEveryHour(host);
      await prisma.expertProfile.update({
        where: { id: host.expertProfileId },
        data: { isAcceptingRequests: true, bookingMode: "REQUEST" },
      });
      const plan = await prisma.consultationPlan.create({
        data: {
          title: "Noon consultation",
          pricePaise: BigInt(150_000),
          expertProfileId: host.expertProfileId,
          durationInHours: 1,
        },
      });
      const row = await prisma.availabilityWindowCustom.findFirstOrThrow({
        where: { expertProfileId: host.expertProfileId },
        select: { id: true },
      });
      const consultee: SeededConsultee = await seedConsultee();
      sessionUser.current = { id: consultee.userId };
      const organizationId = hold.sponsored
        ? await seedSponsor(consultee.userId)
        : null;
      const { startsAt, early, granted } = noonAndClocks();
      vi.useFakeTimers({ ...ONLY_DATE, now: early });

      const res = await sendBehind(
        hold,
        {
          expertProfileId: host.expertProfileId,
          plan: { table: "ConsultationPlan", id: plan.id },
          learner: consultee,
          organizationId,
        },
        granted,
        async () => {
          const out = await requestForApproval(
            new NextRequest(
              "https://x.test/api/scheduling/request-for-approval",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Idempotency-Key": randomUUID(),
                },
                body: JSON.stringify({
                  expertProfileId: host.expertProfileId,
                  consultationPlanId: plan.id,
                  availabilityWindowCustomId: row.id,
                  startsAt: startsAt.toISOString(),
                  endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
                  ...(organizationId ? { organizationId } : {}),
                }),
              },
            ),
          );
          return {
            status: out.status,
            code: ((await out.json()) as { code?: string }).code,
          };
        },
      );
      vi.useRealTimers();

      expect({
        ...res,
        requests: await prisma.consultation.count({
          where: { consultationPlanId: plan.id },
        }),
        held: await heldOccurrences(host),
        notices: await stagedNotices([host.userId, consultee.userId]),
      }).toEqual({
        status: 409,
        code: "REQUEST_TOO_SOON",
        requests: 0,
        held: 0,
        notices: 0,
      });
    },
    30_000,
  );
});

describe("a paid trial that waits", () => {
  it.each(HOLDS)(
    "for %s is refused as too soon when it is granted past the lead, and no order is minted",
    async (_lock, hold) => {
      const host = await seedHost();
      await publishEveryHour(host);
      const plan = await prisma.mentorshipPlan.create({
        data: {
          title: "Trial plan",
          pricePaise: BigInt(400_000),
          expertProfileId: host.expertProfileId,
          sessionsPerWeek: 1,
          durationInMonths: 1,
          sessionDurationInHours: 1,
          totalSessions: 4,
          trialEnabled: true,
          trialDurationMinutes: 30,
          trialPricePaise: BigInt(50_000),
        },
      });
      const buyer = await seedBuyer();
      sessionUser.current = {
        id: buyer.userId,
        role: "LEARNER",
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: null,
        name: "Buyer",
      };
      vi.mocked(createPaymentIntent, { deep: true }).mockClear();
      const organizationId = hold.sponsored
        ? await seedSponsor(buyer.userId)
        : null;
      const { startsAt, early, granted } = noonAndClocks();
      vi.useFakeTimers({ ...ONLY_DATE, now: early });

      const res = await sendBehind(
        hold,
        {
          expertProfileId: host.expertProfileId,
          plan: { table: "MentorshipPlan", id: plan.id },
          learner: buyer,
          organizationId,
        },
        granted,
        async () => {
          const out = await requestTrial(
            new NextRequest("http://localhost/api/trials", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                learnerProfileId: buyer.learnerProfileId,
                expertProfileId: host.expertProfileId,
                mentorshipPlanId: plan.id,
                slot: {
                  startsAt: startsAt.toISOString(),
                  endsAt: new Date(
                    startsAt.getTime() + 30 * 60_000,
                  ).toISOString(),
                },
                ...(organizationId ? { organizationId } : {}),
              }),
            }),
          );
          return {
            status: out.status,
            code: ((await out.json()) as { code?: string }).code,
          };
        },
      );
      vi.useRealTimers();

      expect({
        ...res,
        trials: await prisma.trial.count({
          where: { mentorshipPlanId: plan.id },
        }),
        held: await heldOccurrences(host),
        notices: await stagedNotices([host.userId, buyer.userId]),
        payments: await prisma.payment.count({
          where: { userId: buyer.userId },
        }),
        ordersMinted: vi.mocked(createPaymentIntent, { deep: true }).mock.calls
          .length,
      }).toEqual({
        status: 409,
        code: "REQUEST_TOO_SOON",
        trials: 0,
        held: 0,
        notices: 0,
        payments: 0,
        ordersMinted: 0,
      });
    },
    30_000,
  );
});
