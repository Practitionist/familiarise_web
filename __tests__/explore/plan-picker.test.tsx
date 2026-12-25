/**
 * The booking panel's plan picker: a radio group naming every plan, its
 * length under the name and its price beside it, arrow keys moving the choice, and two
 * plans of the same length told apart by their names.
 */

import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPrice: (paise: number) => `₹${paise}` }),
}));

import {
  PlanPicker,
  type PlanPickerChoice,
} from "@/app/explore/experts/[expertId]/components/PlanPicker";

const CHOICES: PlanPickerChoice[] = [
  { id: "a", name: "Career Strategy Session", length: "1 h", pricePaise: 1499 },
  { id: "b", name: "Mock Interview", length: "1 h", pricePaise: 1999 },
  {
    id: "c",
    name: "A very long plan name that will not fit on one line of the panel",
    length: "2 h",
    pricePaise: 2999,
  },
];

function Picker({ onChange }: Readonly<{ onChange?: (id: string) => void }>) {
  const [value, setValue] = React.useState("a");
  return (
    <PlanPicker
      label="Consultation plan"
      choices={CHOICES}
      value={value}
      onChange={(id) => {
        setValue(id);
        onChange?.(id);
      }}
    />
  );
}

const radio = (name: RegExp) => screen.getByRole("radio", { name });

it("is a radio group naming every plan, with its length and price", () => {
  render(<Picker />);
  expect(
    screen.getByRole("radiogroup", { name: "Consultation plan" }),
  ).toBeInTheDocument();
  expect(screen.getAllByRole("radio")).toHaveLength(3);
  expect(radio(/Career Strategy Session/)).toHaveTextContent("1 h₹1499");
  expect(radio(/Mock Interview/)).toHaveTextContent("1 h₹1999");
});

it("tells two plans of the same length apart by name, with no (2) suffix", () => {
  render(<Picker />);
  const sameLength = screen
    .getAllByRole("radio")
    .filter((el) => el.textContent?.includes("1 h₹"));
  expect(
    sameLength.map((el) => el.querySelector("[title]")?.textContent),
  ).toEqual(["Career Strategy Session", "Mock Interview"]);
  expect(screen.queryByText(/\(2\)/)).toBeNull();
});

it("gives a long name a title so the truncated text can still be read", () => {
  render(<Picker />);
  expect(
    screen.getByTitle(
      "A very long plan name that will not fit on one line of the panel",
    ),
  ).toBeInTheDocument();
});

it("checks the chosen plan, and only it is in the tab order", () => {
  render(<Picker />);
  expect(radio(/Career Strategy/)).toHaveAttribute("aria-checked", "true");
  expect(radio(/Career Strategy/)).toHaveAttribute("tabIndex", "0");
  expect(radio(/Mock Interview/)).toHaveAttribute("aria-checked", "false");
  expect(radio(/Mock Interview/)).toHaveAttribute("tabIndex", "-1");
});

it("a click changes the selection", () => {
  const onChange = vi.fn();
  render(<Picker onChange={onChange} />);
  fireEvent.click(radio(/Mock Interview/));
  expect(onChange).toHaveBeenCalledWith("b");
  expect(radio(/Mock Interview/)).toHaveAttribute("aria-checked", "true");
  expect(radio(/Career Strategy/)).toHaveAttribute("aria-checked", "false");
});

it("arrow keys move the choice and the focus, wrapping round", () => {
  const onChange = vi.fn();
  render(<Picker onChange={onChange} />);
  fireEvent.keyDown(radio(/Career Strategy/), { key: "ArrowDown" });
  expect(onChange).toHaveBeenLastCalledWith("b");
  expect(radio(/Mock Interview/)).toHaveFocus();
  fireEvent.keyDown(radio(/Mock Interview/), { key: "ArrowRight" });
  expect(onChange).toHaveBeenLastCalledWith("c");
  fireEvent.keyDown(radio(/very long/), { key: "ArrowDown" });
  expect(onChange).toHaveBeenLastCalledWith("a");
  fireEvent.keyDown(radio(/Career Strategy/), { key: "ArrowUp" });
  expect(onChange).toHaveBeenLastCalledWith("c");
  expect(radio(/very long/)).toHaveFocus();
});

it("reports nothing when the chosen plan is chosen again", () => {
  const onChange = vi.fn();
  render(<Picker onChange={onChange} />);
  fireEvent.click(radio(/Career Strategy/));
  expect(onChange).not.toHaveBeenCalled();
});

it("an arrow key on a lone plan keeps it without reporting a change", () => {
  const onChange = vi.fn();
  render(
    <PlanPicker
      label="Consultation plan"
      choices={[CHOICES[0]]}
      value="a"
      onChange={onChange}
    />,
  );
  fireEvent.keyDown(radio(/Career Strategy/), { key: "ArrowDown" });
  expect(onChange).not.toHaveBeenCalled();
  expect(radio(/Career Strategy/)).toHaveFocus();
});

it("ignores other keys", () => {
  const onChange = vi.fn();
  render(<Picker onChange={onChange} />);
  fireEvent.keyDown(radio(/Career Strategy/), { key: "a" });
  expect(onChange).not.toHaveBeenCalled();
});
