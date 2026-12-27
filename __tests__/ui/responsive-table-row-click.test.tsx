/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeAll, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/dashboard/admin/money/disputes",
  useSearchParams: () => new URLSearchParams(),
}));

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

interface Row {
  id: string;
  label: string;
}

const COLUMNS: ResponsiveColumn<Row>[] = [
  {
    key: "label",
    header: "Label",
    primary: true,
    cell: (row) => (
      <div>
        <span>{row.label}</span>
        <span data-copyable="" title={row.id}>
          {row.id.slice(-8).toUpperCase()}
        </span>
      </div>
    ),
  },
];

const ROWS: Row[] = [{ id: "row-12345678", label: "Row one" }];

function renderTable(onRowClick: Mock) {
  render(
    <ResponsiveTable<Row>
      columns={COLUMNS}
      rows={ROWS}
      getRowId={(row) => row.id}
      onRowClick={onRowClick}
    />,
  );
  return {
    labels: screen.getAllByText("Row one"),
    copyableIds: screen.getAllByText("12345678"),
  };
}

function selectElementText(el: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

afterEach(() => {
  cleanup();
  mockPush.mockReset();
  window.getSelection()?.removeAllRanges();
});

it("does not activate a row across a double-click selection sequence on a copyable ID", () => {
  const onRowClick = vi.fn();
  const { copyableIds } = renderTable(onRowClick);

  for (const idEl of copyableIds) {
    window.getSelection()?.removeAllRanges();
    // First click of a double-click fires before the browser populates the selection.
    fireEvent.mouseDown(idEl, { detail: 1 });
    fireEvent.mouseUp(idEl, { detail: 1 });
    fireEvent.click(idEl, { detail: 1 });

    // Second click populates the word selection and completes the double-click.
    fireEvent.mouseDown(idEl, { detail: 2 });
    selectElementText(idEl);
    fireEvent.mouseUp(idEl, { detail: 2 });
    fireEvent.click(idEl, { detail: 2 });
    fireEvent.dblClick(idEl, { detail: 2 });
  }

  expect(onRowClick).not.toHaveBeenCalled();
});

it("does not activate a row when the click ends a drag text selection", () => {
  const onRowClick = vi.fn();
  const { labels } = renderTable(onRowClick);
  selectElementText(labels[0]);

  fireEvent.click(labels[0]);

  expect(onRowClick).not.toHaveBeenCalled();
});

it("activates a row on a plain click after clearing an unrelated selection", () => {
  const onRowClick = vi.fn();
  const { labels } = renderTable(onRowClick);
  window.getSelection()?.removeAllRanges();

  fireEvent.click(labels[0]);

  expect(onRowClick).toHaveBeenCalledTimes(1);
});

it("ignores copyable ID clicks on getRowHref tables while following plain row clicks", () => {
  render(
    <ResponsiveTable<Row>
      columns={[
        { key: "label", header: "Label", primary: true, cell: (r) => r.label },
        {
          key: "id",
          header: "ID",
          cell: (r) => (
            <span data-copyable="" title={r.id}>
              {r.id.slice(-8).toUpperCase()}
            </span>
          ),
        },
      ]}
      rows={ROWS}
      getRowId={(r) => r.id}
      getRowHref={(r) => `/rows/${r.id}`}
    />,
  );
  const link = document.querySelector<HTMLAnchorElement>("a[data-row-link]");
  const linkClick = vi.fn((e: MouseEvent) => e.preventDefault());
  link?.addEventListener("click", linkClick);

  const copyable = screen.getAllByText("12345678")[0];
  fireEvent.click(copyable, { detail: 1 });
  selectElementText(copyable);
  fireEvent.click(copyable, { detail: 2 });
  expect(linkClick).not.toHaveBeenCalled();

  window.getSelection()?.removeAllRanges();
  const row = copyable.closest("tr");
  if (row) fireEvent.click(row);
  expect(linkClick).toHaveBeenCalledTimes(1);
});
