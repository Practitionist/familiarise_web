/**
 * "Copy these hours to other days" on the weekly arm: offered on a day whose
 * hours are all valid, it asks which days, says which of them already have
 * hours that will be replaced, and copies only once the expert confirms.
 */
import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import type { SlotsType } from "@/utils/schedule/types";
import { editorProps, validRow } from "../fixtures/availability-editor.vt";

const WEEK = {
  monday: [validRow("09:00", "12:00"), validRow("14:00", "17:00")],
  tuesday: [validRow("06:00", "07:00"), validRow("20:00", "21:00")],
  friday: [validRow("22:00", "02:00")],
};

const copyButton = (day: string) =>
  screen.queryByRole("button", {
    name: `Copy these hours to other days (${day})`,
  });

function renderWeek(weeklySlots: SlotsType = WEEK) {
  const onCopyDay = vi.fn();
  render(<AvailabilityEditor {...editorProps({ weeklySlots, onCopyDay })} />);
  return onCopyDay;
}

/** Opens Monday's copy panel and returns it. */
function openMonday() {
  const trigger = copyButton("Monday")!;
  fireEvent.click(trigger);
  return {
    trigger,
    panel: screen.getByRole("group", { name: "Copy Monday's hours to" }),
  };
}

describe("where the copy control is offered", () => {
  it("is on every weekly day that has hours, named for its day", () => {
    renderWeek();
    expect(copyButton("Monday")).toBeTruthy();
    expect(copyButton("Tuesday")).toBeTruthy();
    expect(copyButton("Friday")).toBeTruthy();
    expect(copyButton("Wednesday")).toBeNull();
  });

  it("is not on a day with a time still marked wrong", () => {
    renderWeek({
      ...WEEK,
      monday: [
        validRow("09:00", "12:00"),
        {
          startTime: "11:00",
          endTime: "13:00",
          isValid: false,
          errorMessage: "Overlaps another slot",
        },
      ],
    });
    expect(copyButton("Monday")).toBeNull();
    expect(copyButton("Tuesday")).toBeTruthy();
  });

  it("is not on the custom-dates arm", () => {
    render(
      <AvailabilityEditor
        {...editorProps({
          scheduleType: "CUSTOM",
          weeklySlots: WEEK,
          customSlots: { "2026-11-20": [validRow("09:00", "10:00")] },
        })}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /^Copy these hours/ }),
    ).toBeNull();
  });
});

describe("choosing the days", () => {
  it("lists the other six days, each a named checkbox, none ticked", () => {
    renderWeek();
    const { trigger, panel } = openMonday();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const boxes = within(panel).getAllByRole("checkbox");
    expect(
      boxes.map((box) => (box as HTMLInputElement).labels?.[0]?.textContent),
    ).toEqual([
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
      "Sunday",
    ]);
    expect(boxes.every((box) => !(box as HTMLInputElement).checked)).toBe(true);
  });

  it("says which days already have hours that will be replaced", () => {
    renderWeek();
    const { panel } = openMonday();
    expect(
      within(panel).getByRole("checkbox", { name: "Tuesday" }),
    ).toHaveAccessibleDescription("Replaces the 2 slots on Tuesday");
    expect(
      within(panel).getByRole("checkbox", { name: "Friday" }),
    ).toHaveAccessibleDescription("Replaces the 1 slot on Friday");
    expect(
      within(panel).getByRole("checkbox", { name: "Wednesday" }),
    ).toHaveAccessibleDescription("");
  });

  it("copies nothing until a day is ticked and the copy is confirmed", () => {
    const onCopyDay = renderWeek();
    const { panel } = openMonday();
    const confirm = within(panel).getByRole("button", { name: "Copy hours" });
    expect(confirm).toBeDisabled();

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Thursday" }));
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Tuesday" }));
    expect(onCopyDay).not.toHaveBeenCalled();
    expect(confirm).toBeEnabled();

    fireEvent.click(confirm);
    expect(onCopyDay).toHaveBeenCalledTimes(1);
    expect(onCopyDay).toHaveBeenCalledWith("monday", ["tuesday", "thursday"]);
  });

  it("closes after the copy, says what was copied and puts focus back on its button", () => {
    renderWeek();
    const { trigger, panel } = openMonday();
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Sunday" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Copy hours" }));

    expect(
      screen.queryByRole("group", { name: "Copy Monday's hours to" }),
    ).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("status").textContent).toBe(
      "Copied Monday's hours to Sunday.",
    );
    expect(document.activeElement).toBe(trigger);
  });

  it("an unticked day is left out, and Cancel copies nothing", () => {
    const onCopyDay = renderWeek();
    const { trigger, panel } = openMonday();
    const tuesday = within(panel).getByRole("checkbox", { name: "Tuesday" });
    fireEvent.click(tuesday);
    fireEvent.click(tuesday);
    expect(
      within(panel).getByRole("button", { name: "Copy hours" }),
    ).toBeDisabled();

    fireEvent.click(tuesday);
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(onCopyDay).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("group", { name: "Copy Monday's hours to" }),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopened, the earlier ticks are gone.
    fireEvent.click(trigger);
    expect(
      within(
        screen.getByRole("group", { name: "Copy Monday's hours to" }),
      ).getByRole("checkbox", { name: "Tuesday" }),
    ).not.toBeChecked();
  });

  it("is reached and worked by keyboard alone: every control is a native button or checkbox in reading order", () => {
    renderWeek({ monday: WEEK.monday });
    const { trigger, panel } = openMonday();
    const controls = [
      trigger,
      ...within(panel).getAllByRole("checkbox"),
      within(panel).getByRole("button", { name: "Copy hours" }),
      within(panel).getByRole("button", { name: "Cancel" }),
    ];
    for (const control of controls) {
      expect(["BUTTON", "INPUT"]).toContain(control.tagName);
      expect(control.getAttribute("tabindex")).toBeNull();
    }
    // Reading order is tab order: each control follows the one before it.
    for (let i = 1; i < controls.length; i += 1) {
      expect(
        controls[i - 1].compareDocumentPosition(controls[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(trigger.getAttribute("type")).toBe("button");
  });
});
