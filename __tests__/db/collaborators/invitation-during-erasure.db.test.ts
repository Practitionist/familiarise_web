/**
 * An invitation to a plan's team against the real erasure, or the profile deletion, of the expert it is for, on two
 * connections in both orders: whichever reaches the account first decides, so nobody joins a team, or is invited to
 * one, after they are gone.
 */
import { describe, expect, it, vi } from "vitest";
import "../../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import {
  holdOpen,
  openDuringErasure,
  waitOrAnswered,
} from "../erasure-harness";
import { waitForLockWaiters } from "../seed";
import { invitePresenter } from "../stream/harness-chat";

vi.mock("../../../lib/collaborators/notifications", () => ({
  stageCollaboratorNotifications: vi.fn(async function () {
    return {};
  }),
  sendOwedCohostEmails: vi.fn(),
}));
vi.mock("../../../lib/stream/chat-channel/after-commit", () => ({
  scheduleChatPass: vi.fn(),
}));

import {
  inviteCollaborator,
  respondToInvitation,
} from "../../../lib/collaborators/service";
import { endCollaborationsForUser } from "../../../lib/collaborators/ending";
import {
  ErasureBlockedByBookingsError,
  scrubUser,
} from "../../../lib/compliance/erasure/scrub-user";

/** A webinar next week and a verified expert, signed in once, as an erasure finds them. */
async function seedPlanAndGuest() {
  const webinar = await seedWebinar();
  const guest = await seedHost();
  await prisma.expertProfile.update({
    where: { id: guest.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  await prisma.session.create({
    data: {
      token: randomUUID(),
      userId: guest.userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  return { webinar, guest };
}
type Seeded = Awaited<ReturnType<typeof seedPlanAndGuest>>;

const answer = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error: unknown) => (error as { code?: string }).code ?? error,
  );

const accept = ({ guest }: Seeded, collaboratorId: string) =>
  answer(
    respondToInvitation({
      collaboratorId,
      expertProfileId: guest.expertProfileId,
      userId: guest.userId,
      response: "ACCEPTED",
      seenTerms: { role: "CO_HOST", sharePercent: 10 },
    }),
  );

const liveOn = (planId: string) =>
  prisma.collaborator.count({
    where: { webinarPlanId: planId, status: { in: ["PENDING", "ACCEPTED"] } },
  });

describe("an invitation and the erasure of the expert it is for", () => {
  it("cannot be accepted once the erasure reached the account", async () => {
    const seeded = await seedPlanAndGuest();
    const { webinar, guest } = seeded;
    const id = await invitePresenter(webinar.planId, guest.expertProfileId);

    expect(
      await openDuringErasure(guest.userId, () => accept(seeded, id)),
    ).toBe("INVITEE_INELIGIBLE");
    expect(await liveOn(webinar.planId)).toBe(0);
  });

  it("stands when it was accepted first, and the erasure is refused", async () => {
    const seeded = await seedPlanAndGuest();
    const { webinar, guest } = seeded;
    const id = await invitePresenter(webinar.planId, guest.expertProfileId);
    // The accept stops at the plan's row, after it took the account.
    const plan = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "WebinarPlan" WHERE "id" = ${webinar.planId} FOR UPDATE`,
    );
    const accepted = accept(seeded, id);
    let erasure: Promise<unknown> | undefined;
    try {
      await waitForLockWaiters(1);
      erasure = scrubUser(prisma, guest.userId).then(
        () => "erased",
        (error: unknown) => error,
      );
      await waitOrAnswered(2, erasure);
    } finally {
      await plan.release();
    }

    expect(await accepted).toBe("done");
    expect(await erasure).toBeInstanceOf(ErasureBlockedByBookingsError);
    expect(await liveOn(webinar.planId)).toBe(1);
  });

  it("is not sent once the erasure reached the account", async () => {
    const { webinar, guest } = await seedPlanAndGuest();

    expect(
      await openDuringErasure(guest.userId, () =>
        answer(
          inviteCollaborator({
            ref: { planType: "webinar", planId: webinar.planId },
            expertProfileId: guest.expertProfileId,
            role: "CO_HOST",
            sharePercent: 10,
            invitedByProfileId: webinar.host.expertProfileId,
          }),
        ),
      ),
    ).toBe("INVITEE_INELIGIBLE");
    expect(await liveOn(webinar.planId)).toBe(0);
  });
});

it("an invitation cannot be accepted once the expert's profile deletion reached the profile", async () => {
  const seeded = await seedPlanAndGuest();
  const { webinar, guest } = seeded;
  const id = await invitePresenter(webinar.planId, guest.expertProfileId);
  // What the deletion writes first: the profile, then the end of its places.
  const deletion = await holdOpen(async (tx) => {
    await tx.expertProfile.update({
      where: { id: guest.expertProfileId },
      data: { deletedAt: new Date() },
    });
    await endCollaborationsForUser(tx, guest.userId, {
      endedByUserId: guest.userId,
    });
  });
  const accepted = accept(seeded, id);
  try {
    await waitForLockWaiters(1);
  } finally {
    await deletion.release();
  }

  expect(await accepted).toBe("INVITEE_INELIGIBLE");
  expect(await liveOn(webinar.planId)).toBe(0);
});
