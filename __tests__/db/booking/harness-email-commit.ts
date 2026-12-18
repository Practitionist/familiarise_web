/**
 * The shared shape of a database-tier case whose required email must commit
 * with the change it reports: with the outbox write failing, the change does
 * not commit and no row is written; the retry commits both; a later run writes
 * nothing more. A suite mocks `lib/email/deliver` with `stageFaultMock`.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { stageFault } from "./harness-edges";

export interface EmailCommitCase {
  emailType: string;
  /** Runs the change once, through its real door or sweep. */
  run: () => Promise<unknown>;
  /** The changed row's status, read back. */
  status: () => Promise<string>;
  before: string;
  after: string;
  /** The `emailType` rows for this change, from {@link emailRows}. */
  rows: () => Promise<unknown[][]>;
  expected: unknown[][];
  /** How a run answers when the write failed; by default it rejects with the fault. */
  failed?: (outcome: Promise<unknown>) => Promise<void>;
  /** What the retry answers, when the case pins it. */
  retried?: (outcome: unknown) => void;
  /** How a run answers once the change has committed. */
  again: (outcome: Promise<unknown>) => Promise<void>;
}

const rejectsWithFault = (outcome: Promise<unknown>) =>
  expect(outcome).rejects.toThrow("outbox write failed");

export async function expectEmailCommitsWithChange(
  c: EmailCommitCase,
): Promise<void> {
  stageFault.emailType = c.emailType;
  try {
    await (c.failed ?? rejectsWithFault)(c.run());
  } finally {
    stageFault.emailType = null;
  }
  expect(await c.status()).toBe(c.before);
  expect(await c.rows()).toEqual([]);

  const retried = await c.run();
  c.retried?.(retried);
  expect(await c.status()).toBe(c.after);
  expect(await c.rows()).toEqual(c.expected);

  await c.again(c.run());
  expect(await c.rows()).toEqual(c.expected);
}

const byRecipient = (rows: unknown[][]) =>
  [...rows].sort(([a], [b]) => String(a).localeCompare(String(b)));

/** Each `emailType` row on `entityRef` as [recipient, category]; a null category is required mail. */
export async function emailRows(
  emailType: string,
  entityRef: string,
): Promise<unknown[][]> {
  const rows = await prisma.emailOutbox.findMany({
    where: { emailType, entityRef },
    select: { deliveryUserId: true, deliveryCategory: true },
  });
  return byRecipient(
    rows.map((row) => [row.deliveryUserId, row.deliveryCategory]),
  );
}

/** The expected rows: each user with their category, in {@link emailRows}' order. */
export const expectedRows = (rows: unknown[][]) => byRecipient(rows);

/** The same users, each emailed as required mail. */
export const requiredFor = (userIds: readonly string[]) =>
  expectedRows(userIds.map((userId) => [userId, null]));

/** A new organisation, as the funder of a seat or a booking. */
export const seedFundingOrg = () =>
  prisma.organization.create({
    data: {
      name: "Funding org",
      slug: `db-tier-${randomUUID()}`,
    },
    select: { id: true },
  });
