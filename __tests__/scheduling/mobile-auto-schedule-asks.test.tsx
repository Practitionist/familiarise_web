/**
 * The phone's auto-schedule: it names the plan week and how many sessions it
 * will place, and when only some fit it asks before placing any.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const allocateSlots = vi.hoisted(() => vi.fn());
vi.mock("@/lib/scheduling/allocationService", () => ({
  AllocationService: { allocateSlots },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({ toast }));

import { MobileAutoSchedule } from "@/components/scheduling/MobileAutoSchedule";
import type { MentorshipEntitlement } from "@/lib/booking/entitlement";

const entitlement = (
  nextBatch: number,
  change: Partial<MentorshipEntitlement> = {},
): MentorshipEntitlement => ({
  total: 6,
  completed: 0,
  scheduled: 0,
  rescheduling: 0,
  held: 0,
  remaining: 6,
  planEndsAt: new Date("2027-01-16T18:30:00.000Z"),
  cycle: {
    ordinal: 0,
    count: 3,
    nextBatch,
    windowStart: new Date("2026-12-26T18:30:00.000Z"),
    windowEnd: new Date("2027-01-02T18:30:00.000Z"),
  } as MentorshipEntitlement["cycle"],
  ...change,
});

const onDone = vi.fn();
function show(change: Partial<Parameters<typeof MobileAutoSchedule>[0]> = {}) {
  render(
    <MobileAutoSchedule
      eventType="mentorship"
      eventId="sub-1"
      expertId="cp-1"
      zone="Asia/Kolkata"
      entitlement={entitlement(2)}
      topUp
      onDone={onDone}
      {...change}
    />,
  );
}
const place = () =>
  fireEvent.click(screen.getByRole("button", { name: /^Auto-schedule/ }));
const optionsOf = (call: number) =>
  allocateSlots.mock.calls[call][3] as {
    allowPartial?: boolean;
    idempotencyKey: string;
  };
const shortage = (placeableSessions: number) => ({
  success: false,
  httpStatus: 422,
  errorCode: "SLOT_SHORTAGE",
  error: "Only some sessions fit in the free times.",
  placeableSessions,
  requiredSessions: 2,
});

beforeEach(() => {
  allocateSlots.mockReset();
  onDone.mockReset();
});

it("names the plan week, its dates, the zone and how many sessions it will place", () => {
  show();
  expect(
    screen.getByText(/Week 1 of 3 .* 27 Dec .* 2 Jan .* 0 of 6 booked/),
  ).toBeInTheDocument();
  expect(screen.getByText(/Asia\/Kolkata/)).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Auto-schedule 2 sessions" }),
  ).toBeEnabled();
});

it("asks before placing part of a week, and Not now places nothing", async () => {
  allocateSlots.mockResolvedValue(shortage(1));
  show();
  place();
  expect(
    await screen.findByRole("alertdialog", {
      name: "Only 1 of 2 sessions fit",
    }),
  ).toBeInTheDocument();
  expect(optionsOf(0).allowPartial).toBeFalsy();
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(allocateSlots).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();
});

it("places the part that fits once it is agreed, as a request of its own", async () => {
  allocateSlots.mockResolvedValueOnce(shortage(1)).mockResolvedValueOnce({
    success: true,
    httpStatus: 200,
    partial: true,
    placedSessions: 1,
    requiredSessions: 2,
  });
  show();
  place();
  fireEvent.click(
    await screen.findByRole("button", { name: "Schedule 1 now" }),
  );
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(optionsOf(1).allowPartial).toBe(true);
  expect(optionsOf(1).idempotencyKey).not.toBe(optionsOf(0).idempotencyKey);
  // Counted against the six sold, not this week's two.
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringMatching(/^1 of 6 sessions now have times\./),
    }),
  );
});

it("offers the hours page, not a part, when nothing fits", async () => {
  allocateSlots.mockResolvedValue(shortage(0));
  show();
  place();
  expect(await screen.findByRole("alert")).toHaveTextContent(/fit in the free/);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Edit my hours" }).getAttribute("href"),
  ).toBe("/dashboard/expert/cp-1/availability");
});

it("never offers part of a released session's new time, which the server refuses", async () => {
  allocateSlots.mockResolvedValue(shortage(1));
  show({
    topUp: false,
    releasing: true,
    entitlement: entitlement(0, { rescheduling: 2 }),
  });
  place();
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("has no button when the open week already has its times", () => {
  show({
    entitlement: entitlement(0, { held: 2, scheduled: 2, remaining: 4 }),
  });
  expect(screen.getByText(/is set/)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});
