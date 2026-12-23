/**
 * The queue keyboard hook: j and k move, Enter opens, extra keys run their
 * action, and nothing fires while the operator is typing or a dialog is open.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";

const onMove = vi.fn();
const onOpen = vi.fn();
const onAssign = vi.fn();
const onHelp = vi.fn();

function Queue({
  index,
  dialog = false,
  resetKey,
}: Readonly<{ index: number; dialog?: boolean; resetKey?: string }>) {
  useListKeyboardNav({
    count: 3,
    index,
    onMove,
    onOpen,
    keys: { a: onAssign, "?": onHelp },
    resetKey,
  });
  return (
    <div>
      <input aria-label="Search" />
      <textarea aria-label="Reply" />
      <select aria-label="Sort">
        <option>Newest</option>
      </select>
      <div aria-label="Note" contentEditable suppressContentEditableWarning />
      <a href="#row">Row link</a>
      {dialog && <div role="dialog">Confirm</div>}
    </div>
  );
}

beforeEach(() => vi.clearAllMocks());

it("moves with j and k and stays inside the list", () => {
  const { rerender } = render(<Queue index={-1} />);
  fireEvent.keyDown(document.body, { key: "j" });
  expect(onMove).toHaveBeenLastCalledWith(0);
  rerender(<Queue index={1} />);
  fireEvent.keyDown(document.body, { key: "j" });
  expect(onMove).toHaveBeenLastCalledWith(2);
  fireEvent.keyDown(document.body, { key: "k" });
  expect(onMove).toHaveBeenLastCalledWith(0);
  rerender(<Queue index={2} />);
  onMove.mockClear();
  fireEvent.keyDown(document.body, { key: "j" });
  expect(onMove).not.toHaveBeenCalled();
});

it("starts at the first row from no row, with j and with k, and Enter opens nothing until then", () => {
  render(<Queue index={-1} />);
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: "j" });
  expect(onMove).toHaveBeenLastCalledWith(0);
  onMove.mockClear();
  fireEvent.keyDown(document.body, { key: "k" });
  expect(onMove).toHaveBeenLastCalledWith(0);
});

it("moves to no row when the reset key changes, and not when it stays", () => {
  const { rerender } = render(<Queue index={2} resetKey="page-1" />);
  expect(onMove).not.toHaveBeenCalled();
  rerender(<Queue index={2} resetKey="page-1" />);
  expect(onMove).not.toHaveBeenCalled();
  rerender(<Queue index={2} resetKey="page-2" />);
  expect(onMove).toHaveBeenCalledTimes(1);
  expect(onMove).toHaveBeenLastCalledWith(-1);
});

it("gives one key for a list's page, search, sort and filters", () => {
  const list = {
    page: 1,
    q: "",
    sort: null,
    filters: { status: null as string | null },
  };
  const key = listViewKey(list);
  expect(listViewKey({ ...list, filters: { status: null } })).toBe(key);
  expect(listViewKey({ ...list, page: 2 })).not.toBe(key);
  expect(listViewKey({ ...list, q: "rao" })).not.toBe(key);
  expect(listViewKey({ ...list, sort: { key: "when", dir: "asc" } })).not.toBe(
    key,
  );
  expect(listViewKey({ ...list, filters: { status: "OPEN" } })).not.toBe(key);
});

it("opens the current row on Enter and runs the page's own keys with it", () => {
  render(<Queue index={1} />);
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(onOpen).toHaveBeenCalledWith(1);
  fireEvent.keyDown(document.body, { key: "a" });
  expect(onAssign).toHaveBeenCalledWith(1);
  fireEvent.keyDown(document.body, { key: "?" });
  expect(onHelp).toHaveBeenCalledTimes(1);
});

it.each(["Search", "Reply", "Sort", "Note"])(
  "ignores keys typed in the %s field",
  (name) => {
    render(<Queue index={0} />);
    const field = screen.getByLabelText(name);
    // jsdom does not derive isContentEditable from the attribute.
    if (name === "Note")
      Object.defineProperty(field, "isContentEditable", { value: true });
    for (const key of ["j", "k", "a", "?", "Enter"])
      fireEvent.keyDown(field, { key });
    expect(onMove).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onAssign).not.toHaveBeenCalled();
    expect(onHelp).not.toHaveBeenCalled();
  },
);

it("ignores keys while a dialog is open", () => {
  render(<Queue index={0} dialog />);
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "a" });
  expect(onMove).not.toHaveBeenCalled();
  expect(onAssign).not.toHaveBeenCalled();
});

it("leaves modified keys and Enter on a link alone", () => {
  render(<Queue index={0} />);
  fireEvent.keyDown(document.body, { key: "j", ctrlKey: true });
  fireEvent.keyDown(document.body, { key: "a", metaKey: true });
  fireEvent.keyDown(screen.getByRole("link", { name: "Row link" }), {
    key: "Enter",
  });
  expect(onMove).not.toHaveBeenCalled();
  expect(onAssign).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
});
