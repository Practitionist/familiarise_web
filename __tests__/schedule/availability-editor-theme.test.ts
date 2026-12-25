/**
 * The hours editor is drawn on the light Availability page and in the dark
 * onboarding wizard, so its colours must be theme tokens. Onboarding is dark
 * through the token values on `body:has(.onboarding-shell)`, not through a
 * `.dark` class, so a `dark:` variant never applies there and a fixed neutral
 * is wrong even with one.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

const SHARED_EDITOR_FILES = [
  "components/schedule/AvailabilityEditor.tsx",
  "components/schedule/AvailabilityGrid.tsx",
  "components/schedule/CopyDayHours.tsx",
  "components/schedule/SlotValidationFeedback.tsx",
  "components/schedule/WeekCalendar.tsx",
];

/** A colour utility on a fixed neutral, with any variants in front of it. */
const FIXED_NEUTRAL =
  /(?:[a-z-]+(?:\[[^\]]*\])?:)*(?:bg|text|border|ring|ring-offset|divide|outline|fill|stroke|from|via|to|placeholder|decoration|accent|caret|shadow)-(?:zinc|gray|slate|neutral|stone|white|black)(?:-\d{2,3})?(?:\/\d+)?(?![\w-])/g;

const read = (file: string) =>
  fs.readFileSync(path.join(process.cwd(), file), "utf8");

describe("the shared hours editor's colours", () => {
  it.each(SHARED_EDITOR_FILES)("%s uses no fixed neutral colour", (file) => {
    expect(read(file).match(FIXED_NEUTRAL) ?? []).toEqual([]);
  });

  it("the check sees a fixed neutral, with or without variants or a dark pair", () => {
    const found = (classes: string) => classes.match(FIXED_NEUTRAL) ?? [];
    expect(found("text-zinc-600 hover:bg-zinc-100 bg-white")).toEqual([
      "text-zinc-600",
      "hover:bg-zinc-100",
      "bg-white",
    ]);
    expect(found("text-gray-900 dark:text-gray-100")).toEqual([
      "text-gray-900",
      "dark:text-gray-100",
    ]);
    expect(found("border-black/10 data-[state=on]:bg-slate-50")).toEqual([
      "border-black/10",
      "data-[state=on]:bg-slate-50",
    ]);
  });

  it("the check passes theme tokens and layout utilities", () => {
    const classes =
      "text-muted-foreground bg-muted/50 border-border hover:bg-accent text-primary-foreground bg-card text-center border-dashed text-sm whitespace-nowrap";
    expect(classes.match(FIXED_NEUTRAL)).toBeNull();
  });
});
