/**
 * A mentorship session that went back to the plan, and the one set in its place, on real Postgres: it takes the first
 * one's use of the organisation's limit, so it is never counted or charged again.
 */
import { describe, expect, it } from "vitest";

import {
  addOne,
  charges,
  drop,
  EXTRA,
  giveBack,
  type Live,
  meters,
  moveAll,
  ON_TOP,
  parked,
  placed,
  receivable,
  rule,
  schedule,
  scheduled,
  SESSION,
  standing,
  walletOf,
} from "./harness-extra-session";
import { ofOrg } from "./harness-mentorship-limit";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { expireStaleRequests } from "../../../scripts/appointments/expire-stale-requests";
import { HOUR_MS } from "../booking/harness";
import {
  allFindingsOf,
  amountsOn,
  bill,
  refund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const ruled =
  (outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE") => async (plan: Live) =>
    rule(plan, await parked(plan), outcome);

it("a surcharge on an invoice booking is owed in the books as soon as it is charged", async () => {
  const plan = await placed("INVOICE");
  expect(await receivable(plan)).toBe(4 * SESSION + ON_TOP);
  expect(await allFindingsOf(plan)).toEqual([]);
  expect((await bill(plan)).totalPaise).toBe(4 * SESSION + ON_TOP);
});

it("a move that puts a session in each one's place changes nothing", async () => {
  const plan = await placed();
  const { invoiceId } = await bill(plan);
  await moveAll(plan);
  expect(await amountsOn(invoiceId!)).toEqual([]);
  expect(await meters(plan)).toEqual({ used: 4, past: 1 });
  expect(await allFindingsOf(plan)).toEqual([]);
});

describe("a session that went back to the plan, and the one set in its place", () => {
  it.each(["LICENSE", "INVOICE", "WALLET"] as const)(
    "four on a limit of four, one dropped and one set: four uses and no charge (%s)",
    async (funding) => {
      const plan = await scheduled(funding);
      const [owed, held] = [await receivable(plan), await walletOf(plan)];
      await drop(plan);
      // Until it is replaced, the dropped session keeps its use.
      expect(await meters(plan)).toEqual({ used: 4, past: 0 });
      await schedule(plan);
      expect(await standing(plan)).toHaveLength(4);
      expect(await meters(plan)).toEqual({ used: 4, past: 0 });
      expect(await charges(plan)).toEqual([]);
      expect([await receivable(plan), await walletOf(plan)]).toEqual([
        owed,
        held,
      ]);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it.each([
    ["the last", 0],
    ["the first", 3],
  ])(
    "four on a limit of three, %s dropped and one set: still one charge",
    async (_, back) => {
      const plan = await scheduled("LICENSE", { cap: 3 });
      expect(await charges(plan)).toEqual([EXTRA]);
      await drop(plan, back);
      await schedule(plan);
      expect(await meters(plan)).toEqual({ used: 4, past: 1 });
      expect(await charges(plan)).toEqual([EXTRA]);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it("two dropped, two set, and one of those dropped and set again", async () => {
    const plan = await scheduled("WALLET", { cap: 3 });
    const held = await walletOf(plan);
    await drop(plan);
    await drop(plan);
    await schedule(plan);
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await charges(plan)).toHaveLength(1);
    expect(await walletOf(plan)).toBe(held);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it.each([
    ["the learner gave it back", giveBack],
    ["the expert missed it", ruled("HOST_ABSENT")],
    ["our outage lost it", ruled("PLATFORM_OUTAGE")],
  ])("%s", async (_, leaves) => {
    const plan = await scheduled();
    await leaves(plan);
    expect(await standing(plan)).toHaveLength(3);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 0 });
    expect(await charges(plan)).toEqual([]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("two moves with no new time for 30 days: the sweep returns both, and each one set takes a use back", async () => {
    const plan = await scheduled("LICENSE", { cap: 3 });
    const released = (await standing(plan)).slice(0, 2).map((o) => o.id);
    await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "isTentative" = true, "completionStatus" = 'RESCHEDULED', "updatedAt" = now() - interval '31 days' WHERE "id" = ANY(${released}::uuid[])`;
    await expireStaleRequests();
    for (const perWeek of [3, 4]) {
      await prisma.mentorship.update({
        where: { id: plan.eventId },
        data: { sessionsPerWeek: perWeek },
      });
      await schedule(plan);
      expect(await standing(plan)).toHaveLength(perWeek);
      expect(await meters(plan)).toEqual({ used: 4, past: 1 });
      expect(await charges(plan)).toEqual([EXTRA]);
    }
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("a programme that blocks and is full still takes the replacement, and nothing more", async () => {
    const plan = await scheduled("LICENSE", {
      terms: { overageBehavior: "BLOCK" },
    });
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    await expect(addOne(plan)).rejects.toMatchObject({
      code: "PROGRAM_CAP_EXHAUSTED",
    });
  });

  it("set in a later period, it takes the use of the period that counted the first", async () => {
    const plan = await scheduled();
    const { id, programId, orgMembershipId } =
      await prisma.programAssignment.findFirstOrThrow({
        where: ofOrg(plan.orgId),
      });
    const yesterday = new Date(Date.now() - HOUR_MS);
    await prisma.programAssignment.update({
      where: { id },
      data: { periodEnd: yesterday, status: "ROLLED" },
    });
    const later = await prisma.programAssignment.create({
      data: {
        programId,
        orgMembershipId,
        periodStart: yesterday,
        periodEnd: new Date(Date.now() + 30 * 24 * HOUR_MS),
      },
    });
    await drop(plan);
    await schedule(plan);
    const used = await prisma.programAssignment.findMany({
      where: { id: { in: [id, later.id] } },
      orderBy: { periodStart: "asc" },
      select: { engagementsUsed: true },
    });
    expect(used.map((a) => a.engagementsUsed)).toEqual([4, 0]);
  });

  it("a quarter given back as goodwill and a session replaced, three times over: a refund leaves the uses its price still pays for, and each replacement counts once", async () => {
    const plan = await scheduled("WALLET");
    for (const quarters of [1, 2, 3]) {
      await refund(plan, SESSION, "GOODWILL");
      expect((await meters(plan)).used).toBe(4 - quarters);
      await drop(plan);
      await schedule(plan);
      expect((await meters(plan)).used).toBe(5 - quarters);
    }
    expect(await standing(plan)).toHaveLength(4);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("sessions refunded and taken off the plan, others replaced: each session on the plan keeps one use", async () => {
    const plan = await scheduled("WALLET");
    for (const taken of [1, 2, 3]) {
      await drop(plan);
      await refund(plan, SESSION);
      await prisma.mentorship.update({
        where: { id: plan.eventId },
        data: { sessionsRefunded: taken },
      });
      expect((await meters(plan)).used).toBe(4 - taken);
      await drop(plan);
      await schedule(plan);
      expect(await standing(plan)).toHaveLength(4 - taken);
      expect((await meters(plan)).used).toBe(4 - taken);
    }
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("a use that goodwill gave back is not taken for nothing: the new session counts", async () => {
    const plan = await scheduled("WALLET");
    await refund(plan, SESSION, "GOODWILL");
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 0 });
  });
});
