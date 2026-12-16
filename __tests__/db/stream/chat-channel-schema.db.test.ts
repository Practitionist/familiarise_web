/**
 * The ChatChannel table's own rules, the booking-history trigger that marks an
 * appointment's chat, and the claim that a mark never makes two Serializable
 * buyers of one webinar conflict.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { newId } from "../../../lib/ids/new-id";
import { markChatDirty } from "../../../lib/stream/chat-channel/dirty-mark";
import { seedUser } from "../seed";
import { gate } from "../booking/harness";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";

const CHECK_VIOLATION = /23514|check constraint/i;
const UNIQUE_VIOLATION = /P2002|Unique constraint|23505/i;

async function pair() {
  const [a, b] = await Promise.all([seedUser(), seedUser()]);
  return a.userId < b.userId ? [a.userId, b.userId] : [b.userId, a.userId];
}

const direct = (low: string, high: string, extra: object = {}) => ({
  id: newId(),
  kind: "DIRECT" as const,
  streamChannelId: `dmh-${randomUUID().replace(/-/g, "").slice(0, 40)}`,
  userLowId: low,
  userHighId: high,
  ...extra,
});

describe("ChatChannel constraints", () => {
  it("keeps only the owner columns of a row's kind, the pair ordered", async () => {
    const [low, high] = await pair();
    const webinar = await seedWebinar({ capacity: 5 });
    await expect(
      prisma.chatChannel.create({
        data: direct(low, high, { webinarId: webinar.webinarId }),
      }),
    ).rejects.toThrow(CHECK_VIOLATION);
    await expect(
      prisma.chatChannel.create({ data: direct(high, low) }),
    ).rejects.toThrow(CHECK_VIOLATION);
    await expect(
      prisma.chatChannel.create({
        data: {
          id: newId(),
          kind: "EVENT",
          streamChannelId: `webinar-${webinar.webinarId}`,
          webinarId: webinar.webinarId,
          userLowId: low,
        },
      }),
    ).rejects.toThrow(CHECK_VIOLATION);
  });

  it("dates every read-only state with its reason", async () => {
    const [low, high] = await pair();
    await expect(
      prisma.chatChannel.create({
        data: direct(low, high, { frozenAt: new Date() }),
      }),
    ).rejects.toThrow(CHECK_VIOLATION);
  });

  it("holds one direct message per pair and scope, the personal scope included", async () => {
    const [low, high] = await pair();
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
      select: { id: true },
    });
    await prisma.chatChannel.create({ data: direct(low, high) });
    await expect(
      prisma.chatChannel.create({ data: direct(low, high) }),
    ).rejects.toThrow(UNIQUE_VIOLATION);
    await expect(
      prisma.chatChannel.create({
        data: direct(low, high, {
          organizationId: org.id,
          streamChannelId: `dmo-${randomUUID().slice(0, 30)}`,
        }),
      }),
    ).resolves.toBeTruthy();
  });

  it("keeps the row when its event is deleted, so its channel can still be removed", async () => {
    const plan = await prisma.webinarPlan.create({
      data: { title: "Database tier plan", pricePaise: 100n },
    });
    const webinar = await prisma.webinar.create({
      data: { webinarPlanId: plan.id, status: "SCHEDULED" },
    });
    const row = await prisma.chatChannel.create({
      data: {
        id: newId(),
        kind: "EVENT",
        streamChannelId: `webinar-${webinar.id}`,
        webinarId: webinar.id,
      },
    });
    await prisma.webinar.delete({ where: { id: webinar.id } });
    await expect(
      prisma.chatChannel.findUnique({ where: { id: row.id } }),
    ).resolves.toMatchObject({ webinarId: null, kind: "EVENT" });
  });
});

const marksFor = (scopeIds: string[]) =>
  prisma.chatChannelDirtyMark.findMany({
    where: { scope: "APPOINTMENT", scopeId: { in: scopeIds } },
  });

const historyRow = (appointmentId: string | null) => ({
  entity: "SEAT" as const,
  entityId: randomUUID(),
  appointmentId,
  fromStatus: "HELD",
  toStatus: "CONFIRMED",
});

describe("the booking history trigger", () => {
  it("writes one mark per appointment of a statement, and none for a row without one", async () => {
    const [one, two] = await Promise.all([
      seedWebinar({ capacity: 5 }),
      seedWebinar({ capacity: 5 }),
    ]);
    await prisma.bookingStatusHistory.createMany({
      data: [
        historyRow(one.appointmentId),
        historyRow(one.appointmentId),
        historyRow(two.appointmentId),
        historyRow(null),
      ],
    });
    const marks = await marksFor([one.appointmentId, two.appointmentId]);
    expect(marks.map((m) => m.scopeId).sort()).toEqual(
      [one.appointmentId, two.appointmentId].sort(),
    );
  });

  it("writes nothing that outlives a rolled-back transaction", async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.bookingStatusHistory.create({
          data: historyRow(webinar.appointmentId),
        });
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await expect(marksFor([webinar.appointmentId])).resolves.toEqual([]);
  });

  it("runs with a pinned search_path", async () => {
    const [fn] = await prisma.$queryRaw<{ config: string[] | null }[]>(
      Prisma.sql`SELECT proconfig AS config FROM pg_proc WHERE proname = 'chat_mark_dirty_from_booking_history'`,
    );
    expect(fn.config).toEqual(["search_path=public, pg_temp"]);
  });
});

describe("two buyers of one webinar", () => {
  it("both commit while each marks the same appointment inside a Serializable transaction", async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    const [first, second] = await Promise.all([
      seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null }),
      seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null }),
    ]);
    const bothIn = gate();
    let parked = 0;
    const buy = (userId: string) =>
      prisma.$transaction(
        async (tx) => {
          // Each buyer reads the shared appointment and writes only its own seat, as a capture does.
          await tx.appointment.findUniqueOrThrow({
            where: { id: webinar.appointmentId },
            select: { id: true },
          });
          await tx.appointmentParticipant.update({
            where: {
              appointmentId_userId: {
                appointmentId: webinar.appointmentId,
                userId,
              },
            },
            data: { holdStartedAt: new Date() },
          });
          await markChatDirty(tx, [
            { scope: "APPOINTMENT", scopeId: webinar.appointmentId },
          ]);
          parked++;
          if (parked === 2) bothIn.open();
          else await bothIn.park();
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );

    await expect(
      Promise.all([buy(first.buyer.userId), buy(second.buyer.userId)]),
    ).resolves.toHaveLength(2);
    await expect(marksFor([webinar.appointmentId])).resolves.toHaveLength(2);
  });
});
