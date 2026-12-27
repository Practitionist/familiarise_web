/**
 * `platform_fee_schedule_valid` on real Postgres: a schedule's author may
 * approve it at once, and its other conditions still refuse their rows.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { isCheckViolation } from "../../lib/db/pg-errors";
import { inRolledBackTransaction } from "./rollback-harness";
import { relaxedInsert, type Values } from "./relaxed-insert-harness";

const CONSTRAINT = "platform_fee_schedule_valid";
const MAKER = randomUUID();
const PROPOSED = new Date("2027-01-01T10:00:00Z");

const schedule = (over: Values): Values => ({
  marketplaceBps: 1000,
  ownLinkBps: 500,
  makerUserId: MAKER,
  createdAt: PROPOSED,
  ...over,
});

const insert = (values: Values) =>
  inRolledBackTransaction((tx) =>
    relaxedInsert(tx, "PlatformFeeSchedule", values, CONSTRAINT).then(
      () => null,
      (error: unknown) => error,
    ),
  );

it("accepts a schedule its author approved the moment it was proposed", async () => {
  expect(
    await insert(schedule({ checkerUserId: MAKER, approvedAt: PROPOSED })),
  ).toBeNull();
});

it.each<[string, Values]>([
  ["an approver with no approval time", { checkerUserId: MAKER }],
  ["an own-link fee above the marketplace fee", { ownLinkBps: 1500 }],
  ["a marketplace fee above 100%", { marketplaceBps: 10001 }],
])("still refuses %s", async (_label, over) => {
  const error = await insert(schedule(over));
  expect(isCheckViolation(error)).toBe(true);
  expect(String(error)).toContain(CONSTRAINT);
});
