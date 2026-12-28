/**
 * The Overview reads every page of pending payouts before saying what waits.
 */
import { expect, it, vi } from "vitest";

import { fetchPayouts } from "@/app/dashboard/organization/[orgId]/home/overview-queries";

it("an older payout past the first page still waits for approval", async () => {
  const payout = (platformApprovalRequiredAt: string | null) => ({
    id: platformApprovalRequiredAt ? "newer" : "older",
    amountPaise: 100,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2026-12-31T00:00:00Z",
    platformApprovalRequiredAt,
  });
  const stats = { totalPaidPaise: 0, pendingPaise: 200, counts: {} };
  const answer = (data: unknown[], hasMore: boolean) =>
    new Response(JSON.stringify({ data, stats, pagination: { hasMore } }));
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(answer([payout("2027-01-01T00:00:00Z")], true))
    .mockResolvedValueOnce(answer([payout(null)], false));
  vi.stubGlobal("fetch", fetcher);

  const { awaiting } = await fetchPayouts("org_1");

  expect(awaiting).toMatchObject({
    count: 1,
    amountPaise: 100,
    payoutId: "older",
  });
  expect(fetcher.mock.calls[1][0]).toContain("offset=1");
  vi.unstubAllGlobals();
});
