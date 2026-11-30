/**
 * The erased-owner guard on file commits, on real Postgres: the share lock
 * reads no row for an erased user, and a commit that reaches it while the
 * scrub holds the user's row waits for the scrub and is then refused.
 */
import prisma from "../../lib/prisma";
import { lockUnerasedUserTx } from "../../lib/compliance/erasure/live-owner";
import { seedHost } from "./booking/harness";

describe("lockUnerasedUserTx", () => {
  it("holds a live user and refuses an erased one", async () => {
    const live = await seedHost();
    const erased = await seedHost();
    await prisma.user.update({
      where: { id: erased.userId },
      data: { erasedAt: new Date() },
    });

    await expect(
      prisma.$transaction((tx) => lockUnerasedUserTx(tx, live.userId)),
    ).resolves.toBe(true);
    await expect(
      prisma.$transaction((tx) => lockUnerasedUserTx(tx, erased.userId)),
    ).resolves.toBe(false);
  });

  it("refuses a commit that waited on the scrub's row lock, and writes nothing", async () => {
    const host = await seedHost();
    const certification = await prisma.certification.create({
      data: {
        userId: host.userId,
        name: "Certificate",
        issuingOrganization: "Issuer",
        issueDate: new Date("2025-01-01T00:00:00Z"),
      },
    });
    let releaseScrub!: () => void;
    const scrubHolds = new Promise<void>((resolve) => {
      releaseScrub = resolve;
    });
    let scrubLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      scrubLocked = resolve;
    });

    // The scrub stamps the user first and holds that row until released.
    const scrub = prisma.$transaction(
      async (tx) => {
        await tx.user.update({
          where: { id: host.userId },
          data: { erasedAt: new Date() },
        });
        scrubLocked();
        await scrubHolds;
      },
      { timeout: 20_000 },
    );
    await locked;

    // A commit in flight: it blocks on the lock, then finds the user erased.
    const commit = prisma.$transaction(
      async (tx) => {
        if (!(await lockUnerasedUserTx(tx, host.userId))) return "refused";
        await tx.certification.updateMany({
          where: { id: certification.id, user: { erasedAt: null } },
          data: { fileStoragePath: `certifications/${host.userId}/late.pdf` },
        });
        return "written";
      },
      { timeout: 20_000 },
    );
    setTimeout(releaseScrub, 300);

    await scrub;
    await expect(commit).resolves.toBe("refused");
    const row = await prisma.certification.findUniqueOrThrow({
      where: { id: certification.id },
      select: { fileStoragePath: true },
    });
    expect(row.fileStoragePath).toBeNull();
  });
});
