/**
 * An appointments page left open enables Join when the window opens, on the
 * page's own clock and without a reload.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { QueryWrapper } from "../fixtures/expert-adapter-world";
import { THIS_WEEK_1, mentorshipRow } from "../fixtures/mentorship-plan-row";
import { EXPERT_JOIN_WINDOW_MS } from "@/lib/appointments/occurrences";

const mockRows: unknown[] = vi.hoisted(() => []);
vi.mock("../../lib/dashboard-queries", () => ({
  createExpertQueries: () => ({
    appointments: {
      queryKey: ["list"],
      queryFn: async () => mockRows,
      staleTime: Infinity,
      initialData: mockRows,
    },
    appointmentsOlder: {
      queryKey: ["older"],
      queryFn: async () => ({ rows: [] }),
      initialPageParam: null,
      getNextPageParam: () => null,
    },
  }),
}));
// Prints what the row's and the detail page's main button would be.
vi.mock("../../components/appointments/AppointmentsShell", () => ({
  AppointmentsShell: ({
    vms,
    adapter,
  }: {
    vms: { id: string }[];
    adapter: { primaryAction: (vm: unknown) => { kind: string } };
  }) => (
    <ul>
      {vms.map((vm) => (
        <li key={vm.id}>{adapter.primaryAction(vm).kind}</li>
      ))}
    </ul>
  ),
}));

import AppointmentsPageClient from "../../app/dashboard/expert/[expertId]/(features)/appointments/AppointmentsPageClient";

const OPENS_AT = Date.parse(THIS_WEEK_1.at) - EXPERT_JOIN_WINDOW_MS;

beforeEach(() => {
  vi.useFakeTimers({ now: OPENS_AT - 20_000 });
  mockRows.length = 0;
  mockRows.push(mentorshipRow([THIS_WEEK_1]));
  global.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [] }),
  })) as unknown as typeof fetch;
});
afterEach(() => vi.useRealTimers());

it("offers Join within half a minute of the window opening", () => {
  render(
    <QueryWrapper>
      <AppointmentsPageClient
        expertId="cp-1"
        viewerZone={{ zone: "Asia/Kolkata", own: true }}
      />
    </QueryWrapper>,
  );
  expect(screen.queryByText("join")).toBeNull();
  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  expect(screen.getByText("join")).toBeInTheDocument();
});
