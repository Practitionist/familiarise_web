/**
 * The erased-owner guard on file commits, on real Postgres: the lock reads no
 * row for an erased user, a commit that reaches it while the scrub holds the
 * user's row waits for the scrub and is then refused, and two swaps of the
 * user's own row under the write lock queue instead of deadlocking.
 */
import { describe, expect, it } from "vitest";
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

  it.each(["share", "write"] as const)(
    "refuses a commit that waited on the scrub's row lock under the %s lock, and writes nothing",
    async (mode) => {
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
          if (!(await lockUnerasedUserTx(tx, host.userId, mode))) {
            return "refused";
          }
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
    },
  );

  it("queues two swaps of one user's row under the write lock: the second loses, neither deadlocks", async () => {
    const host = await seedHost();
    let firstLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });
    const swap = (next: string, onLocked?: () => void) =>
      prisma.$transaction(
        async (tx) => {
          if (!(await lockUnerasedUserTx(tx, host.userId, "write"))) {
            return "erased";
          }
          onLocked?.();
          // Holds the lock long enough for the other swap to reach it.
          await new Promise((resolve) => setTimeout(resolve, 300));
          const { count } = await tx.user.updateMany({
            where: { id: host.userId, image: null, erasedAt: null },
            data: { image: next },
          });
          return count === 1 ? "won" : "lost";
        },
        { timeout: 20_000 },
      );

    const first = swap("https://example.test/a.png", firstLocked);
    await locked;
    const second = swap("https://example.test/b.png");

    await expect(Promise.all([first, second])).resolves.toEqual([
      "won",
      "lost",
    ]);
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: host.userId },
      select: { image: true },
    });
    expect(row.image).toBe("https://example.test/a.png");
  });
});
