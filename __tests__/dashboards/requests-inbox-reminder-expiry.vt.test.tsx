/**
 * An inbox left open across the end of a pay window: the row's Remind leaves
 * at the window's own instant, without waiting for a refetch or another render
 * from the page.
 */

import { afterEach, expect, it, vi } from "vitest";
const mockConsultation = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
}));
// The inbox reaches payout setup, whose clawback notices load the email stack (unloadable in jsdom).
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findMany: (...args: unknown[]) => mockConsultation.findMany(...args),
      count: (...args: unknown[]) => mockConsultation.count(...args),
    },
    mentorship: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    trial: { findMany: vi.fn(), count: vi.fn() },
  },
}));
vi.mock("../../hooks/use-media-query", () => ({
  useIsDesktop: () => true,
}));

import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import { InboxRow } from "@/components/dashboard/shared/requests/InboxRow";
import { toStampDate } from "@/lib/dashboard/requests-inbox-state";
import {
  CP,
  NOW,
  awaitingConsultation,
  serve,
} from "../fixtures/requests-inbox.vt";

afterEach(() => {
  vi.useRealTimers();
});

it("drops Remind when the pay window closes while the inbox stays open", async () => {
  const served = serve([awaitingConsultation]);
  mockConsultation.findMany.mockImplementation(served.findMany);
  mockConsultation.count.mockImplementation(served.count);
  const { rows } = await readRequestsInbox({
    expertProfileId: CP,
    type: "consultation",
    sort: "priority",
    page: 1,
    now: NOW,
  });
  const row = rows[0];
  expect(row.reminderExpiresAt).not.toBeNull();
  const closesAt = toStampDate(row.reminderExpiresAt ?? NOW).getTime();

  vi.useFakeTimers({ now: closesAt - 60_000 });
  render(
    <InboxRow
      row={row}
      viewer={{ zone: "Asia/Kolkata", own: true }}
      selectable={false}
      selected={false}
      busy={false}
      onSelect={() => undefined}
      onAction={() => undefined}
    />,
  );
  expect(screen.queryAllByRole("button", { name: "Remind" })).not.toHaveLength(
    0,
  );

  act(() => {
    vi.advanceTimersByTime(60_000 + 1_000);
  });
  expect(screen.queryAllByRole("button", { name: "Remind" })).toHaveLength(0);
});
