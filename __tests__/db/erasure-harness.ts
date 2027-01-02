/** Seeds and concurrent transactions for the erasure suites. */
import { randomUUID } from "node:crypto";
import prisma, { type Db, type Tx } from "../../lib/prisma";
import { newId } from "../../lib/ids/new-id";
import type { Subject } from "../fixtures/erasure-inventory";
import { waitForLockWaiters } from "./seed";

/** A person with both profiles and one of each thing they own that other rows hang off, and nothing that must stay. */
export async function seedSubject(tx: Tx): Promise<Subject> {
  const user = await tx.user.create({
    data: { name: "Subject", email: `${randomUUID()}@db-tier.example.invalid` },
  });
  const domain = await tx.expertiseDomain.create({
    data: { name: `db-tier-${randomUUID()}` },
  });
  const expert = await tx.expertProfile.create({
    data: { userId: user.id, domainId: domain.id, scheduleType: "WEEKLY" },
  });
  const learner = await tx.learnerProfile.create({ data: { userId: user.id } });
  const plan = {
    title: "Subject's plan",
    pricePaise: BigInt(1),
    expertProfileId: expert.id,
  };
  const consultationPlan = await tx.consultationPlan.create({ data: plan });
  const mentorshipPlan = await tx.mentorshipPlan.create({ data: plan });
  const product = await tx.digitalProduct.create({
    data: {
      ...plan,
      pricePaise: BigInt(0),
      slug: `db-tier-${randomUUID()}`,
      description: "A product",
      category: "DOCUMENT",
    },
  });
  return {
    user: user.id,
    expert: expert.id,
    learner: learner.id,
    consultationPlan: consultationPlan.id,
    mentorshipPlan: mentorshipPlan.id,
    product: product.id,
    report: randomUUID(),
    booking: randomUUID(),
    review: newId(),
    productReview: newId(),
    stranger: randomUUID(),
    classPlan: randomUUID(),
  };
}

/** The transaction as a client, so the scrub's own transaction runs inside the one the test rolls back. */
export function clientOf(tx: Tx): Db {
  return new Proxy(tx, {
    get: (target, key) =>
      key === "$transaction"
        ? (run: (inner: Tx) => unknown) => run(tx)
        : Reflect.get(target, key),
  }) as unknown as Db;
}

/** An open transaction that holds what `take` locked until the returned `release`. */
export async function holdOpen(take: (tx: Tx) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken!: () => void;
  const locked = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      await take(tx);
      taken();
      await released;
    },
    { timeout: 20_000 },
  );
  await Promise.race([locked, done]);
  return {
    release: async () => {
      release();
      await done;
    },
  };
}

/** Resolves once another statement waits for a lock, so the caller knows the other side got that far. */
export async function someoneWaits() {
  for (let i = 0; i < 100; i++) {
    const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Nothing waited for a lock");
}

/** Resolves once `count` statements wait for a lock, or `work` answered without waiting, so its answer decides the test. */
export async function waitOrAnswered(count: number, work: Promise<unknown>) {
  const stop = new AbortController();
  const waiting = waitForLockWaiters(count, stop.signal);
  const answered = work.then(
    () => stop.abort(),
    () => stop.abort(),
  );
  waiting.catch(() => undefined);
  await Promise.race([waiting, answered]);
}

/**
 * Opens a door while the person's real erasure holds their account row, then lets it commit.
 * They must hold a session: the erasure ends it after writing the account, so it stops there.
 */
export async function openDuringErasure<T>(
  userId: string,
  open: () => Promise<T>,
): Promise<T> {
  const { scrubUser } = await import("../../lib/compliance/erasure/scrub-user");
  const sessions = await holdOpen(
    (tx) =>
      tx.$queryRaw`SELECT 1 FROM "Session" WHERE "userId" = ${userId} FOR UPDATE`,
  );
  const erasure = scrubUser(prisma, userId);
  let answer: Promise<T> | undefined;
  try {
    await waitForLockWaiters(1);
    answer = open();
    await waitOrAnswered(2, answer);
  } finally {
    await sessions.release();
  }
  const [, settled] = await Promise.all([erasure, answer]);
  return settled;
}
