/**
 * A plan no-show's once-only marker outlives the 400-day event purge, on real
 * Postgres: an expert's strikes are purged with their age, but each session's
 * `plan-no-show:` marker is kept, so Set outcome on an old void records no
 * second strike and sends nothing.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));

import prisma from "../../../lib/prisma";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import { pruneSystemEvents } from "../../../lib/observability/system-event-retention";
import { HOUR_MS, seedConsultee } from "./harness";
import { settledRoomWithStay } from "./harness-verdicts";
import { planAfter, seedLivePlan } from "./harness-plan-sessions";

const DAY_MS = 24 * HOUR_MS;
const hoursAgo = (hours: number) =>
  new Date(Math.floor((Date.now() - hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** An operator's expert-absent ruling through the Set outcome door. */
const ruleAbsent = async (occurrenceId: string) =>
  overturnSessionOutcome({
    occurrenceId,
    outcome: "HOST_ABSENT",
    actorUserId: (await seedConsultee()).userId,
  });

/** The operator's Confirm of the session. */
const confirmAbsent = async (occurrenceId: string) => {
  const confirmed = await prisma
    .$transaction((tx) =>
      confirmSessionOutcome(tx, { occurrenceId, outcome: "HOST_ABSENT" }),
    )
    .catch(() => null);
  await confirmed?.afterCommit?.();
};

describe("the once-only marker outlives the event purge", () => {
  it("Set outcome on a session whose strike the 400-day purge removed records no second strike and sends nothing", async () => {
    // Sessions 3 and 4 both missed and confirmed; their events then aged 450 and 420 days.
    const plan = await seedLivePlan([24 * 21, 24 * 14, 76, 52].map(hoursAgo));
    const [, , older, newer] = plan.occurrenceIds;
    await prisma.appointmentOccurrence.updateMany({
      where: { id: { in: plan.occurrenceIds.slice(0, 2) } },
      data: { completionStatus: "COMPLETED", outcome: "HELD" },
    });
    for (const id of [older, newer]) {
      await prisma.appointmentOccurrence.update({
        where: { id },
        data: {
          completionStatus: "VOIDED",
          outcome: "HOST_ABSENT",
          outcomeAt: hoursAgo(49),
          voidedAt: hoursAgo(49),
        },
      });
      await settledRoomWithStay(id, plan.learner.userId, hoursAgo(50));
      await confirmAbsent(id);
    }
    expect((await planAfter(plan)).strikes).toEqual([
      "CONSULTANT_NO_SHOW",
      "CONSULTANT_NO_SHOW",
    ]);
    const age = async (occurrenceId: string, days: number) => {
      const createdAt = new Date(Date.now() - days * DAY_MS);
      await prisma.systemEvent.updateMany({
        where: {
          correlationId: `expert-reliability:${plan.host.expertProfileId}`,
          context: { path: ["occurrenceIds"], array_contains: [occurrenceId] },
        },
        data: { createdAt },
      });
      await prisma.systemEvent.updateMany({
        where: { correlationId: `plan-no-show:${occurrenceId}` },
        data: { createdAt },
      });
    };
    await age(older, 450);
    await age(newer, 420);
    for (let run = 0; run < 50; run += 1) {
      const pruned = await pruneSystemEvents({ limit: 500 });
      if (!pruned.hasMore) break;
    }
    expect((await planAfter(plan)).strikes).toEqual([]);
    const notices = async () =>
      (await prisma.notificationOutbox.count({
        where: { entityRef: `appointment:${plan.appointmentId}` },
      })) +
      (await prisma.emailOutbox.count({
        where: { entityRef: `appointment:${plan.appointmentId}` },
      }));
    const sent = await notices();

    await ruleAbsent(older);

    expect((await planAfter(plan)).strikes).toEqual([]);
    expect(await notices()).toBe(sent);
  });
});
