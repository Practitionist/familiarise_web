/**
 * Values that reach an id filter but are not uuids: a label, another system's
 * id, or no value at all. A uuid column raises on each, so each reader must
 * answer as it does for an id no row holds.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => false,
  getStreamChatClient: vi.fn(),
  getStreamVideoClient: vi.fn(),
  withStreamCircuitBreaker: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { resolveTargets, targetKey } from "../../lib/backoffice/target-refs";
import { resolveMeetingAccess } from "../../lib/meetings/access";
import { handlePayoutWebhook } from "../../lib/payments/payouts/payout-service";
import { readAvailabilityGridMarker } from "../../lib/scheduling/availabilityGridMarker";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./booking/harness";
import { seedUser } from "./seed";

it("the availability grid of a signed-out visitor, who names no learner and no event, reads the expert's calendar", async () => {
  const host = await seedHost();
  const marker = await readAvailabilityGridMarker(
    prisma,
    host.expertProfileId,
    null,
    { startsAt: new Date(), endsAt: new Date(Date.now() + HOUR_MS) },
  );
  expect(marker?.consultantUserId).toBe(host.userId);
});

it("a room rebuilt under a new call id still opens by it", async () => {
  const host = await seedHost();
  const consultee = await seedConsultee();
  const startsAt = new Date(Date.now() + HOUR_MS);
  const { occurrenceId } = await seedOneToOne(
    "consultation",
    host,
    consultee,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  const meeting = await prisma.meeting.create({
    data: {
      appointmentOccurrenceId: occurrenceId,
      streamCallId: `occurrence-${occurrenceId}-rnew1`,
    },
  });
  expect(
    await resolveMeetingAccess(`occurrence-${occurrenceId}-rold1`, host.userId),
  ).toMatchObject({ meetingId: meeting.id });
  expect(await resolveMeetingAccess("no-such-room", host.userId)).toMatchObject(
    { reason: "not_found" },
  );
});

it("the audit log resolves its real targets beside one that is a label", async () => {
  const { userId } = await seedUser();
  const refs = await resolveTargets([
    { kind: "User", id: "invited@example.invalid" },
    { kind: "User", id: userId },
    { kind: "Organization", id: "full" },
  ]);
  expect([...refs.keys()]).toEqual([targetKey("User", userId)]);
});

it("a payout webhook whose reference another system chose is recorded as unmatched", async () => {
  const providerPayoutId = `pout_${randomUUID()}`;
  await handlePayoutWebhook(
    "RAZORPAY",
    providerPayoutId,
    "COMPLETED",
    undefined,
    undefined,
    "salary-march",
  );
  expect(
    await prisma.systemEvent.count({
      where: { category: "PAYOUT", message: { contains: providerPayoutId } },
    }),
  ).toBe(1);
});
