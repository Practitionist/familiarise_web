/** The editor shows a sold webinar's time without a picker, and names the button that moves it. */
import { render, screen } from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";
import { expect, it, vi } from "vitest";

vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: () => <p>picker</p>,
}));
vi.mock("../../lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));

import {
  SessionHostProvider,
  SessionTimeField,
} from "../../components/offerings/editor/session-time-field";
import { wrapPlanAsEvent } from "../../components/offerings/editor/load-offering";

const START = "2027-01-04T12:30:00.000Z";

function show(movesAt?: string) {
  function Form() {
    const form = useForm({ defaultValues: { scheduledAt: START } });
    return (
      <FormProvider {...form}>
        <SessionHostProvider expertProfileId="ep-1" movesAt={movesAt}>
          <SessionTimeField
            control={form.control}
            spec={{
              name: "scheduledAt",
              kind: "sessionTime",
              label: "Scheduled for",
            }}
          />
        </SessionHostProvider>
      </FormProvider>
    );
  }
  render(<Form />);
}

it("reads out the time and leads to Move once someone has booked", () => {
  show("/dashboard/consultant/ep-1/appointments/a-1");
  expect(screen.queryByText("picker")).toBeNull();
  expect(screen.getByText(/4 Jan 2027/)).toBeTruthy();
  expect(screen.getByText(/People have booked/)).toBeTruthy();
  expect(screen.getByRole("link").getAttribute("href")).toBe(
    "/dashboard/consultant/ep-1/appointments/a-1",
  );
});

it("keeps the picker while nobody has", () => {
  show();
  expect(screen.getByText("picker")).toBeTruthy();
});

it.each([
  [2, "a-1"],
  [0, null],
])("reads %s booked seats from the editor's plan", (participants, sold) => {
  const event = wrapPlanAsEvent("webinar", {
    id: "p-1",
    webinars: [
      {
        id: "w-1",
        status: "SCHEDULED",
        appointment: { id: "a-1", _count: { participants }, occurrences: [] },
      },
    ],
  });
  expect(event.soldAppointmentId).toBe(sold);
});
