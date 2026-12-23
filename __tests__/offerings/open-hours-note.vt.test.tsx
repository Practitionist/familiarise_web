/**
 * What the 1:1 editors say about the expert's open hours: how many sessions a
 * week fit, or that nobody can book because there are none.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";
import { afterEach, expect, it, vi } from "vitest";

import { OpenHoursNote } from "../../components/offerings/editor/OpenHoursNote";

function show(
  type: "consultation" | "subscription",
  hours: { hasHours: boolean; sessionsAWeek: number } | null,
) {
  const fetcher = vi.fn(async () =>
    hours ? Response.json(hours) : new Response(null, { status: 500 }),
  );
  vi.stubGlobal("fetch", fetcher);
  function Form() {
    const form = useForm({
      defaultValues: { durationInHours: 1, sessionDurationInHours: 1.5 },
    });
    return (
      <FormProvider {...form}>
        <OpenHoursNote type={type} consultantId="ep-1" />
      </FormProvider>
    );
  }
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Form />
    </QueryClientProvider>,
  );
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());

const hoursLink = () => screen.getByRole("link").getAttribute("href");

it("tells a mentorship how many sessions a week fit, for its session length", async () => {
  const fetcher = show("subscription", { hasHours: true, sessionsAWeek: 6 });
  expect(
    await screen.findByText(
      /Your open hours can fit about 6 sessions a week\./,
    ),
  ).toBeTruthy();
  expect(hoursLink()).toBe("/dashboard/consultant/ep-1/availability");
  expect(fetcher).toHaveBeenCalledWith(
    "/api/dashboard/consultant/ep-1/open-hours?sessionMinutes=90",
  );
});

it.each(["consultation", "subscription"] as const)(
  "warns a %s when there are no open hours at all",
  async (type) => {
    show(type, { hasHours: false, sessionsAWeek: 0 });
    expect(await screen.findByText(/You have no open hours/)).toBeTruthy();
    expect(hoursLink()).toBe("/dashboard/consultant/ep-1/availability");
  },
);

it("says when the hours are too short for one session", async () => {
  show("subscription", { hasHours: true, sessionsAWeek: 0 });
  expect(
    await screen.findByText(/too short for a session this long/),
  ).toBeTruthy();
});

it("adds nothing to a consultation that can be booked, or when the read fails", async () => {
  for (const hours of [{ hasHours: true, sessionsAWeek: 9 }, null]) {
    const fetcher = show("consultation", hours);
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(screen.queryByRole("link")).toBeNull();
  }
});
