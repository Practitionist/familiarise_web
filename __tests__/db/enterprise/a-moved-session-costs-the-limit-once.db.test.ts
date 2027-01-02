/**
 * A plan session an organisation pays for costs its limit once however often it moves, on real Postgres: a session
 * whose room was opened stays on the booking as history when it moves, and is never counted or refused as a new one.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).markupEmailMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);

import {
  book,
  mentorship,
  ofOrg,
  place,
  seatMember,
} from "./harness-mentorship-limit";
import { answerMove, askToMove, movedState } from "../booking/harness-moves";
import { futureAt } from "../booking/harness";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";

runAsRegisteredPlatform();

it("a session whose room was opened moves twice with its organisation's limit used up, and uses it once", async () => {
  // One session is all the limit covers, and past it the programme refuses.
  const member = await seatMember(1, { overageBehavior: "BLOCK" });
  const sold = await mentorship(400_000, 4);
  await book(member, sold.body);
  await place(member, sold, 1);
  const first = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: {
      appointment: { mentorship: { requestedById: member.learnerProfileId } },
    },
    select: { id: true, appointmentId: true },
  });
  const { appointmentId } = first;
  // A move stays in the plan's open week, so the session starts in it.
  await prisma.appointmentOccurrence.update({
    where: { id: first.id },
    data: { startsAt: futureAt(2, 10), endsAt: futureAt(2, 11) },
  });
  const booking = {
    appointmentId,
    host: sold.host,
    learner: {
      userId: member.userId,
      learnerProfileId: member.learnerProfileId,
    },
  };
  const standing = async () => (await movedState(appointmentId)).sessions;

  for (const to of [futureAt(3, 12), futureAt(4, 14)]) {
    const [session] = await standing();
    await prisma.meeting.create({
      data: {
        streamCallId: `session-${randomUUID()}`,
        appointmentOccurrenceId: session!.id,
      },
    });
    const asked = await askToMove("expert", booking, {
      to,
      slotIds: [session!.id],
    });
    expect(asked).toMatchObject({ status: 200 });
    expect(await answerMove("learner", booking, "accept")).toMatchObject({
      status: 200,
    });

    const [moved, ...others] = await standing();
    expect(others).toEqual([]);
    expect(moved).toMatchObject({
      startsAt: to,
      completionStatus: "SCHEDULED",
    });
    const used = await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(member.orgId),
      select: {
        engagementsUsed: true,
        utilizations: { select: { appointmentIds: true } },
      },
    });
    expect(used).toEqual({
      engagementsUsed: 1,
      utilizations: [{ appointmentIds: [moved!.id] }],
    });
  }
});
