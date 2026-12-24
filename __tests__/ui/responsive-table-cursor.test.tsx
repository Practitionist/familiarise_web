/**
 * A list walked with j and k tells assistive technology where the cursor is:
 * the row is marked current, and a text-only polite region names it.
 */
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";

interface Person {
  id: string;
  name: string;
  email: string;
  city: string;
}

const PEOPLE: Person[] = [
  { id: "p1", name: "Asha Rao", email: "asha@example.test", city: "Pune" },
  { id: "p2", name: "Bilal Khan", email: "bilal@example.test", city: "Delhi" },
  {
    id: "p3",
    name: "Chitra Iyer",
    email: "chitra@example.test",
    city: "Kochi",
  },
];

const COLUMNS: ResponsiveColumn<Person>[] = [
  {
    key: "who",
    header: "Person",
    primary: true,
    cell: (person) => (
      <span>
        <span>{person.name}</span>
        <span>{person.email}</span>
        <span aria-hidden="true">•</span>
      </span>
    ),
  },
  { key: "city", header: "City", cell: (person) => person.city },
];

function Table({
  currentRowId,
  rows = PEOPLE,
}: Readonly<{ currentRowId?: string | null; rows?: Person[] }>) {
  return (
    <ResponsiveTable<Person>
      columns={COLUMNS}
      rows={rows}
      getRowId={(person) => person.id}
      getRowHref={(person) => `/people/${person.id}`}
      currentRowId={currentRowId}
    />
  );
}

const region = () => document.querySelector('[aria-live="polite"]');
const currentRows = () =>
  screen
    .getAllByRole("row")
    .filter((row) => row.getAttribute("aria-current") === "true");

it("marks no row and announces nothing while the cursor is on no row", () => {
  render(<Table currentRowId={null} />);
  expect(currentRows()).toEqual([]);
  expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(0);
  expect(region()).toHaveTextContent("");
});

it("marks the cursor's row current and names it in a polite text-only region", () => {
  const { rerender } = render(<Table currentRowId={null} />);
  // The region is there before the cursor moves, so the move is what gets announced.
  const live = region();
  expect(live).not.toBeNull();

  rerender(<Table currentRowId="p2" />);
  const [row] = currentRows();
  expect(currentRows()).toHaveLength(1);
  expect(row).toHaveTextContent("Bilal Khan");
  expect(row).toHaveAttribute("data-state", "selected");
  expect(region()).toBe(live);
  expect(live).toHaveTextContent("Row 2 of 3: Bilal Khan bilal@example.test", {
    normalizeWhitespace: false,
  });
  expect(live?.querySelector("a, button, input")).toBeNull();

  rerender(<Table currentRowId="p3" />);
  expect(currentRows()).toHaveLength(1);
  expect(live).toHaveTextContent("Row 3 of 3: Chitra Iyer chitra@example.test");

  rerender(<Table currentRowId={null} />);
  expect(currentRows()).toEqual([]);
  expect(live).toHaveTextContent("");
});

it("marks the phone card of the cursor's row as well", () => {
  render(<Table currentRowId="p1" />);
  const cards = Array.from(document.querySelectorAll("li")).filter(
    (item) => item.querySelector('[aria-current="true"]') !== null,
  );
  expect(cards).toHaveLength(1);
  expect(cards[0]).toHaveTextContent("Asha Rao");
});

it("treats a cursor on a row that is no longer listed as no row", () => {
  render(<Table currentRowId="gone" />);
  expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(0);
  expect(region()).toHaveTextContent("");
});

it("has no cursor region on a table that is not walked by keyboard", () => {
  render(<Table />);
  expect(region()).toBeNull();
});
