/** A class or webinar on its expert's profile, with every fact and with few. */
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ProgramTicket } from "@/app/explore/experts/[expertId]/components/ProgramTicket";
import type { Program } from "@/lib/explore/programs";

vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  BuyerPrice: ({ paise }: { paise: number }) => <>₹{paise / 100}</>,
}));

const cls = (over: object = {}) =>
  ({
    id: "c1",
    type: "class",
    title: "Advanced Class",
    subtitle: "A path to your next role",
    description: null,
    pricePaise: 8_000_000,
    totalSessions: 72,
    durationInMonths: 6,
    level: "ADVANCED",
    language: "English",
    imageUrl: "/placeholder.svg",
    classes: [],
    ...over,
  }) as unknown as Program;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

it("leads with the start date, in India time, when a batch is set", () => {
  // 7:00 pm on the 12th in India.
  const batch = { id: "b1", schedulingPeriodStartsAt: "2027-01-12T13:30:00Z" };
  render(<ProgramTicket program={cls({ classes: [batch] })} />);
  const ticket = screen.getByRole("article");
  expect(ticket).toHaveTextContent("Starts12Jan");
  expect(ticket).toHaveTextContent("Tue, 7:00 pm IST · 72 sessions over 6");
  expect(ticket).toHaveTextContent("₹80000");
});

it("leads with the number of sessions while no date is set", () => {
  render(<ProgramTicket program={cls()} />);
  const ticket = screen.getByRole("article");
  expect(ticket).toHaveTextContent("72sessions");
  expect(ticket).not.toHaveTextContent("Starts");
  expect(ticket).not.toHaveTextContent("IST");
  expect(ticket.querySelector("img")).toBeNull();
  expect(
    screen.getByRole("link", { name: "View details for Advanced Class" }),
  ).toHaveAttribute("href", "/explore/programs/plans/classes/c1");
});

it("shows a free webinar by its length, with its picture and the viewer's seat", () => {
  render(
    <ProgramTicket
      program={
        {
          ...cls(),
          id: "w1",
          type: "webinar",
          durationInHours: 0.5,
          webinars: [],
          pricePaise: 0,
          imageUrl: "https://cdn.example/cover.jpg",
          isRegistered: true,
        } as unknown as Program
      }
    />,
  );
  const ticket = screen.getByRole("article");
  expect(ticket).toHaveTextContent("30minutes");
  expect(ticket).toHaveTextContent("One live session");
  expect(ticket).toHaveTextContent("Free");
  expect(ticket).toHaveTextContent(/registered/i);
  expect(ticket.querySelector("img")).not.toBeNull();
  expect(screen.getByRole("link")).toHaveAttribute(
    "href",
    "/explore/programs/plans/webinars/w1",
  );
});
