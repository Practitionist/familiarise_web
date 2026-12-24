/**
 * The shared shape of a database-tier case whose required email must commit
 * with the change it reports: with the outbox write failing, or the template
 * throwing, the change does not commit and no row is written; the retry commits
 * both; a later run writes nothing more. A suite mocks `lib/email/deliver` with
 * `stageFaultMock` and `lib/email/render` with a render mock from `harness-edges`.
 */
import { expect } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { renderFault, stageFault } from "./harness-edges.vt";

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
  /** This change's bell rows, for a change that stages its bells in the same transaction. */
  bells?: () => Promise<number>;
  /** How a run answers when the email failed; by default it rejects with the fault. */
  failed?: (outcome: Promise<unknown>) => Promise<void>;
  /** What else the retry must have left, read after it. */
  afterRetry?: () => Promise<void>;
  /** What the retry answers, when the case pins it. */
  retried?: (outcome: unknown) => void;
  /** How a run answers once the change has committed. */
  again: (outcome: Promise<unknown>) => Promise<void>;
}

/** How the required email fails on the first run: its outbox write, or its template. */
export const EMAIL_FAULTS = ["write", "render"] as const;
export type EmailFault = (typeof EMAIL_FAULTS)[number];

const FAULT_ERROR: Record<EmailFault, string> = {
  write: "outbox write failed",
  render: "could not be rendered",
};

function setFault(fault: EmailFault, emailType: string | null): void {
  if (fault === "write") stageFault.emailType = emailType;
  else renderFault.on = emailType !== null;
}

export async function expectEmailCommitsWithChange(
  c: EmailCommitCase,
  fault: EmailFault = "write",
): Promise<void> {
  setFault(fault, c.emailType);
  try {
    await (
      c.failed ??
      ((outcome: Promise<unknown>) =>
        expect(outcome).rejects.toThrow(FAULT_ERROR[fault]))
    )(c.run());
  } finally {
    setFault(fault, null);
  }
  expect(await c.status()).toBe(c.before);
  expect(await c.rows()).toEqual([]);
  if (c.bells) expect(await c.bells()).toBe(0);

  const retried = await c.run();
  c.retried?.(retried);
  expect(await c.status()).toBe(c.after);
  expect(await c.rows()).toEqual(c.expected);
  if (c.bells) expect(await c.bells()).toBeGreaterThan(0);
  await c.afterRetry?.();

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

/** Bell rows of `workflowId` reaching any of `userIds`. */
export const bellRows =
  (workflowId: string, userIds: readonly string[]) => () =>
    prisma.notificationOutbox.count({
      where: { workflowId, recipients: { hasSome: [...userIds] } },
    });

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
