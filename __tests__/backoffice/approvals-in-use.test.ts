/**
 * @jest-environment node
 */

/** Approvals is listed while a second admin exists to approve, or a proposal is still open. */

import {
  approvalsInUse,
  proposalStatusWhere,
} from "../../lib/backoffice/ops-proposals";

jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

const NOW = new Date("2026-12-09T06:30:00.000Z");

function db(admins: number, openProposals: number) {
  return {
    user: { count: jest.fn(async () => admins) },
    opsActionProposal: { count: jest.fn(async () => openProposals) },
  };
}

type Db = Parameters<typeof approvalsInUse>[0];

it("is in use with two active admins, from one count", async () => {
  const mock = db(2, 0);
  expect(await approvalsInUse(mock as unknown as Db, NOW)).toBe(true);
  expect(mock.user.count).toHaveBeenCalledWith({
    where: { role: "ADMIN", banned: false },
  });
  expect(mock.opsActionProposal.count).not.toHaveBeenCalled();
});

it("is in use with one admin while a proposal is still open", async () => {
  const mock = db(1, 1);
  expect(await approvalsInUse(mock as unknown as Db, NOW)).toBe(true);
  // The same predicate the Approvals list opens on.
  expect(mock.opsActionProposal.count).toHaveBeenCalledWith({
    where: proposalStatusWhere("PROPOSED", NOW),
  });
});

it("is not in use with one admin and nothing open", async () => {
  expect(await approvalsInUse(db(1, 0) as unknown as Db, NOW)).toBe(false);
});
