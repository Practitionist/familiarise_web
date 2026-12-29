/**
 * A released seat's page is a dead end only for the seat: it points back to
 * Appointments and on to the events a learner can book instead.
 */

import { expect, it } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { NoLongerRegistered } from "../../app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/NoLongerRegistered";

it("says a free seat can be taken again only when it can", () => {
  const { rerender } = render(
    <NoLongerRegistered learnerId="cp_1" canRegisterAgain />,
  );
  expect(
    screen.getByText(/You can register again while seats remain/),
  ).toBeInTheDocument();
  rerender(<NoLongerRegistered learnerId="cp_1" />);
  expect(screen.queryByText(/register again/)).toBeNull();
});

it("offers Appointments and a way to find another event", () => {
  render(<NoLongerRegistered learnerId="cp_1" />);
  expect(
    screen.getByRole("heading", {
      name: "You are no longer registered for this event",
    }),
  ).toBeInTheDocument();
  expect(
    screen
      .getByRole("link", { name: "Go to Appointments" })
      .getAttribute("href"),
  ).toBe("/dashboard/learner/cp_1/appointments?tab=cancelled");
  expect(
    screen.getByRole("link", { name: "Browse events" }).getAttribute("href"),
  ).toBe("/explore/programs");
});
