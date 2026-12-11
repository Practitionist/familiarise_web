/** Seeds for erasure suites that run inside a transaction the test rolls back. */
import { randomUUID } from "node:crypto";
import type { Db, Tx } from "../../lib/prisma";
import type { Subject } from "../fixtures/erasure-inventory";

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
