/** An expert's weekly rows as the viewer's own week. */
import { expect, it } from "vitest";
import { weeklyHours } from "@/lib/explore/weekly-hours";

// A Wednesday.
const NOW = new Date("2026-11-04T06:00:00.000Z");
const row = (
  day: "MONDAY" | "TUESDAY" | "SUNDAY",
  from: number,
  to: number,
  timezone = "Asia/Kolkata",
) => ({
  timezone,
  localStartDay: day,
  localStartMinutes: from * 60,
  localEndDay: day,
  localEndMinutes: to * 60,
});

it("lists days from Monday, joining windows that touch and leaving empty days out", () => {
  expect(
    weeklyHours(
      [
        row("TUESDAY", 18, 20),
        row("MONDAY", 11, 12),
        row("MONDAY", 10, 11),
        row("MONDAY", 15, 16),
      ],
      "Asia/Kolkata",
      NOW,
    ),
  ).toEqual([
    { day: "Monday", hours: ["10:00 am – 12:00 pm", "3:00 pm – 4:00 pm"] },
    { day: "Tuesday", hours: ["6:00 pm – 8:00 pm"] },
  ]);
});

it("moves a window to the viewer's own day", () => {
  expect(weeklyHours([row("MONDAY", 5, 7)], "America/New_York", NOW)).toEqual([
    { day: "Sunday", hours: ["6:30 pm – 8:30 pm"] },
  ]);
});

it("skips a row with no local time", () => {
  const broken = { ...row("SUNDAY", 9, 10), localStartMinutes: null };
  expect(weeklyHours([broken], "Asia/Kolkata", NOW)).toEqual([]);
});
