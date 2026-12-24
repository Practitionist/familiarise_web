/**
 * A second renewal of one plan fails on the renewal's unique column, and the
 * checkout handler's matcher must recognise that column by the name Postgres reports.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { isUniqueViolationOn } from "../../lib/db/unique-violation";
import { relaxedInsert } from "./relaxed-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";

it("a duplicate renewal is a unique violation on renewedFromMentorshipId", async () => {
  const err = await inRolledBackTransaction(async (tx) => {
    const [original, renewal, second] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    await relaxedInsert(tx, "Mentorship", { id: original });
    await relaxedInsert(tx, "Mentorship", {
      id: renewal,
      renewedFromMentorshipId: original,
    });
    await relaxedInsert(tx, "Mentorship", { id: second });
    return tx.mentorship
      .updateMany({
        where: { id: second },
        data: { renewedFromMentorshipId: original },
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
  });

  expect(isUniqueViolationOn(err, "renewedFromMentorshipId")).toBe(true);
  expect(isUniqueViolationOn(err, "renewedFromSubscriptionId")).toBe(false);
});
