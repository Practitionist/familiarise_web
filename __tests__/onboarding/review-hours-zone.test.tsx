/**
 * The wizard's Review step shows the hours in the zones the availability step
 * typed them in, and names each zone.
 */
import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

let mockDeviceZone: string | null = vi.hoisted(() => "Asia/Kolkata");
vi.mock("../../hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: mockDeviceZone, isLoading: false }),
}));

import ExpertReviewForm from "@/app/form/onboarding/components/ExpertReviewForm";
import type { OnboardingFormData } from "@/utils/onboarding";
import { onboardingHoursFromEditor } from "@/utils/schedule/onboarding-hours";

const noop = () => undefined;

/** Monday 09:00 to 17:00 as the availability step stores it when typed in `zone`. */
const mondayNineToFive = (zone: string) =>
  onboardingHoursFromEditor(
    {
      scheduleType: "WEEKLY",
      weeklySlots: {
        monday: [{ startTime: "09:00", endTime: "17:00", isValid: true }],
      },
      customSlots: {},
    },
    zone,
  );

const renderReview = (formData: Partial<OnboardingFormData>) =>
  render(
    <ExpertReviewForm onSubmit={noop} onBack={noop} formData={formData} />,
  );

/** The weekly rows as the Review step prints them. */
const weeklyRows = () =>
  screen
    .getAllByText("Monday")
    .map((day) => day.parentElement?.textContent ?? "");

beforeEach(() => {
  mockDeviceZone = "Asia/Kolkata";
});

it("a first-time expert in India sees the hours they typed, not UTC, with the zone named", () => {
  renderReview(mondayNineToFive("Asia/Kolkata"));
  expect(weeklyRows()).toEqual(["Monday 9:00 AM to 5:00 PM"]);
  expect(screen.getByText(/Times are in IST \(UTC\+05:30\)\.$/)).toBeTruthy();
});

it("shows weekly hours in the account's zone when the device is in another", () => {
  mockDeviceZone = "America/Los_Angeles";
  renderReview({
    timezone: "Asia/Kolkata",
    ...mondayNineToFive("Asia/Kolkata"),
  });
  expect(weeklyRows()).toEqual(["Monday 9:00 AM to 5:00 PM"]);
  expect(screen.getByText(/Times are in IST \(UTC\+05:30\)\.$/)).toBeTruthy();
});

it("shows custom dates in the same zone as the editor, the account's, and names it", () => {
  mockDeviceZone = "America/Los_Angeles";
  renderReview({
    timezone: "Asia/Kolkata",
    scheduleType: "CUSTOM",
    customSlots: [
      {
        startsAt: "2026-01-06T04:30:00.000Z",
        endsAt: "2026-01-06T06:30:00.000Z",
      },
    ],
  });
  expect(
    screen.getByText(/Dates and times are in IST \(UTC\+05:30\)\.$/),
  ).toBeTruthy();
  expect(screen.getByText("Tuesday, January 6, 2026")).toBeTruthy();
  expect(screen.getByText("10:00 AM")).toBeTruthy();
  expect(screen.getByText("12:00 PM")).toBeTruthy();
});
