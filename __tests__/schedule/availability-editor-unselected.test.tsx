/**
 * The line under the schedule-type choice: only the chosen type is saved, and
 * hours typed under the other are kept while the expert edits and discarded
 * once the hours are saved.
 */
import { describe, expect, it } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { editorProps, validRow } from "../fixtures/availability-editor";

const ONLY_CHOSEN = "Only the chosen type is saved.";
const note = () =>
  screen.getByText(/^Only the chosen type is saved/).textContent;

describe("the note about the schedule type that is not chosen", () => {
  it("says the weekly time ranges typed there will not be saved", () => {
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
    expect(note()).toBe(
      `${ONLY_CHOSEN} The 3 time ranges under "Same hours every week" are kept while you edit and discarded once your hours are saved.`,
    );
  });

  it("says the chosen dates typed there will not be saved", () => {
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
    expect(note()).toBe(
      `${ONLY_CHOSEN} The 2 dates under "Only on chosen dates" are kept while you edit and discarded once your hours are saved.`,
    );
  });

  it("uses the singular for one time range and for one date", () => {
    const { rerender } = render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          weeklySlots: { monday: [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(note()).toBe(
      `${ONLY_CHOSEN} The 1 time range under "Same hours every week" is kept while you edit and discarded once your hours are saved.`,
    );
    rerender(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "WEEKLY",
          customSlots: { "2026-11-20": [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(note()).toBe(
      `${ONLY_CHOSEN} The 1 date under "Only on chosen dates" is kept while you edit and discarded once your hours are saved.`,
    );
  });

  it("says nothing when nothing is typed there", () => {
    render(<AvailabilityEditor {...editorProps({ scheduleType: "WEEKLY" })} />);
    expect(screen.queryByText(/^Only the chosen type is saved/)).toBeNull();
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
