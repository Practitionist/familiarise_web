/** "Move upcoming sessions" on a class whose series was already moved twice says to cancel, and shows no pattern. */
import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../components/scheduling/ClassPatternScheduler", () => ({
  ClassPatternScheduler: () => <p>pattern</p>,
}));

import { ClassSeriesRetimeButton } from "../../components/appointments/detail/ClassSeriesRetimeButton";

const open = (movesLeft: number) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        count: 3,
        sessionMinutes: 60,
        firstStartsAt: null,
        movesLeft,
      }),
    })),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ClassSeriesRetimeButton
        appointmentId="apt-1"
        classId="class-1"
        expertProfileId="profile-1"
        schedulingTimezone="Asia/Kolkata"
        sessionsPerWeek={1}
        onMoved={() => undefined}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Move upcoming sessions" }),
  );
};

it("offers no pattern after two moves", async () => {
  open(0);
  expect(await screen.findByText(/already moved twice/)).toBeTruthy();
  expect(screen.queryByText("pattern")).toBeNull();
});

it("says when the next move is the last one", async () => {
  open(1);
  expect(await screen.findByText(/last time you can move them/)).toBeTruthy();
  expect(screen.getByText("pattern")).toBeTruthy();
});
