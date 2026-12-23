/**
 * The expert's appointments list maps its rows at the adapter's clock tick, so
 * what depends on the time (the tab a row is filed under, the sessions a plan
 * week can take) moves on without a reload.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryWrapper } from "../fixtures/expert-adapter-world.vt";
import {
  NEXT_WEEK_1,
  NEXT_WEEK_2,
  THIS_WEEK_1,
  THIS_WEEK_2,
  mentorshipRow,
} from "../fixtures/mentorship-plan-row";

let mockTick = vi.hoisted(() => new Date("2026-10-11T18:29:45Z"));
vi.mock("../../hooks/use-now-tick", () => ({
  useNowTick: () => mockTick,
}));
const mockRows: unknown[] = vi.hoisted(() => []);
vi.mock("../../lib/dashboard-queries", () => ({
  createConsultantQueries: () => ({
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
// The list's own markup is not under test: print what each row was mapped to.
vi.mock("../../components/appointments/AppointmentsShell", () => ({
  AppointmentsShell: (props: {
    vms: { id: string; bucket: string; sessionsToPlace?: number }[];
  }) => (
    <ul>
      {props.vms.map((vm) => (
        <li key={vm.id}>
          {`${vm.id} ${vm.bucket} places ${vm.sessionsToPlace}`}
        </li>
      ))}
    </ul>
  ),
}));

import { render, screen } from "@testing-library/react";
import AppointmentsPageClient from "../../app/dashboard/consultant/[consultantId]/(features)/appointments/AppointmentsPageClient";

/** A fresh element each time, so a re-render reads the tick again. */
const page = () => (
  <QueryWrapper>
    <AppointmentsPageClient
      consultantId="cp-1"
      viewerZone={{ zone: "Asia/Kolkata", own: true }}
    />
  </QueryWrapper>
);

beforeEach(() => {
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      json: async () => ({ data: [] }),
    };
  }) as unknown as typeof fetch;
  mockRows.length = 0;
});

it("offers the next plan week once the clock tick crosses into it", () => {
  // Plan week 1 (to Sunday 11 October, midnight in Asia/Kolkata) and week 2 are both full.
  mockRows.push(
    mentorshipRow([THIS_WEEK_1, THIS_WEEK_2, NEXT_WEEK_1, NEXT_WEEK_2]),
  );
  mockTick = new Date("2026-10-11T18:29:45Z");
  const { rerender } = render(page());
  expect(
    screen.getByText("subscription-sub-1 upcoming places 0"),
  ).toBeInTheDocument();

  // Thirty seconds on it is Monday 12 October there: week 3 is open to place.
  mockTick = new Date("2026-10-11T18:30:15Z");
  rerender(page());
  expect(
    screen.getByText("subscription-sub-1 upcoming places 2"),
  ).toBeInTheDocument();
});

it("files a plan under Past at the tick after its last placed session ends", () => {
  mockRows.push(mentorshipRow([THIS_WEEK_1]));
  // THIS_WEEK_1 runs 05:30–06:30 UTC on 8 October; a live session keeps a short rejoin grace.
  mockTick = new Date("2026-10-08T06:00:00Z");
  const { rerender } = render(page());
  expect(
    screen.getByText("subscription-sub-1 upcoming places 1"),
  ).toBeInTheDocument();

  mockTick = new Date("2026-10-08T12:00:00Z");
  rerender(page());
  expect(
    screen.getByText("subscription-sub-1 past places 1"),
  ).toBeInTheDocument();
});
