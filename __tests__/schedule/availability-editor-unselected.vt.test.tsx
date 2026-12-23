/**
 * The schedule type that is not selected shows one note in place of its
 * editor: only the selected type is saved, and hours typed under the other
 * are kept while the expert edits and discarded once the hours are saved.
 */
import { describe, expect, it } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { editorProps, validRow } from "../fixtures/availability-editor.vt";

const ONLY_SELECTED = "Only the selected schedule type is saved.";

/** The unselected type's note, title then body. */
const note = (title: string) =>
  Array.from(screen.getByText(title).parentElement?.children ?? []).map(
    (line) => line.textContent,
  );

describe("the note under the schedule type that is not selected", () => {
  it("says the weekly slots typed there will not be saved", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          weeklySlots: {
            monday: [validRow("09:00", "10:00"), validRow("14:00", "15:00")],
            friday: [validRow("22:00", "02:00")],
          },
        })}
      />,
    );
    expect(note("Weekly Recurring is not selected")).toEqual([
      "Weekly Recurring is not selected",
      `${ONLY_SELECTED} The 3 slots typed here are kept while you edit and discarded once your hours are saved.`,
    ]);
  });

  it("says the custom dates typed there will not be saved", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "WEEKLY",
          customSlots: {
            "2026-11-20": [validRow("09:00", "10:00")],
            "2026-11-21": [validRow("09:00", "10:00")],
          },
        })}
      />,
    );
    expect(note("Custom Schedule is not selected")).toEqual([
      "Custom Schedule is not selected",
      `${ONLY_SELECTED} The 2 dates typed here are kept while you edit and discarded once your hours are saved.`,
    ]);
  });

  it("uses the singular for one slot and for one date", () => {
    const { rerender } = render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          weeklySlots: { monday: [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(note("Weekly Recurring is not selected")[1]).toBe(
      `${ONLY_SELECTED} The 1 slot typed here is kept while you edit and discarded once your hours are saved.`,
    );
    rerender(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "WEEKLY",
          customSlots: { "2026-11-20": [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(note("Custom Schedule is not selected")[1]).toBe(
      `${ONLY_SELECTED} The 1 date typed here is kept while you edit and discarded once your hours are saved.`,
    );
  });

  it("says only that the selected type is saved when nothing is typed there", () => {
    render(<AvailabilityEditor {...editorProps({ scheduleType: "WEEKLY" })} />);
    expect(note("Custom Schedule is not selected")).toEqual([
      "Custom Schedule is not selected",
      ONLY_SELECTED,
    ]);
  });

  it("the summary under the editor counts the selected type's hours only", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          weeklySlots: {
            monday: [validRow("09:00", "10:00"), validRow("14:00", "15:00")],
          },
          customSlots: { "2026-11-20": [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(screen.getByText(/^1 valid slot \(1h total\)/)).toBeTruthy();
  });
});
