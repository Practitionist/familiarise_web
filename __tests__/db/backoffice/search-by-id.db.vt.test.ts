/**
 * Search boxes that also find a row by its id. A uuid column has no substring
 * match, so ordinary text must never reach one, and a whole id must still match.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({
    session: { user: { id: "operator", role: "ADMIN" } },
  }),
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_TDS_ADMIN_VIEW: true,
}));

import { GET as tdsGet } from "../../../app/api/admin/tds/route";
import prisma from "../../../lib/prisma";
import {
  inboxCaseWhere,
  parseInboxFilters,
} from "../../../lib/support/inbox-query";
import { seedHost } from "../booking/harness";
import { seedCase, seedUser } from "../seed";

it("the support inbox finds a case by text in its title and by its whole id", async () => {
  const { userId } = await seedUser();
  const word = `needle${randomUUID().slice(0, 8)}`;
  const wanted = await seedCase(userId, { title: `About ${word}` });
  const find = async (q: string) =>
    (
      await prisma.supportCase.findMany({
        where: inboxCaseWhere(
          parseInboxFilters(
            (key) => ({ view: "all", q })[key as "view" | "q"] ?? null,
            userId,
          ),
        ),
        select: { id: true },
      })
    ).map((row) => row.id);

  expect(await find(word.toUpperCase())).toEqual([wanted.id]);
  expect(await find(wanted.id.toUpperCase())).toEqual([wanted.id]);
  expect(await find(`no-such-${word}`)).toEqual([]);
});

it("the consultant TDS view finds a deductee by text in the name and by the whole profile id", async () => {
  const host = await seedHost();
  const name = `needle${randomUUID().slice(0, 8)}`;
  await prisma.user.update({ where: { id: host.userId }, data: { name } });
  await prisma.tDSRecord.create({
    data: {
      expertProfileId: host.expertProfileId,
      financialYear: "2041-42",
      quarter: 1,
      cumulativeAmountCreditedPaise: 100_000,
      tdsAmountPaise: 1_000,
      tdsRateBps: 100,
    },
  });
  const find = async (q: string) => {
    const response = await tdsGet(
      new NextRequest(
        `http://test/api/admin/tds?fy=2041-42&view=consultants&q=${encodeURIComponent(q)}`,
      ),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    return body.consultants.map((c: { deducteeKey: string }) => c.deducteeKey);
  };
  const wanted = `consultant:${host.expertProfileId}`;

  expect(await find(name.toUpperCase())).toEqual([wanted]);
  expect(await find(host.expertProfileId.toUpperCase())).toEqual([wanted]);
  expect(await find(`no-such-${name}`)).toEqual([]);
});
