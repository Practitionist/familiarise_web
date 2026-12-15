"use client";

import { useEffect, useRef } from "react";

import type { ListParams } from "@/hooks/useListParams";

/** True while typing would be hijacked: focus is in a field, or a dialog is open. */
export function listKeysSuspended(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement) {
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      target.isContentEditable ||
      target.closest('[contenteditable=""], [contenteditable="true"]')
    )
      return true;
  }
  return (
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
    ) !== null
  );
}

/** One string for a list's page, search, sort and filters, for `resetKey`. */
export function listViewKey(list: ListParams<string>): string {
  return JSON.stringify([list.page, list.q, list.sort, list.filters]);
}

export interface ListKeyboardNavOptions {
  /** How many rows the list shows. */
  count: number;
  /** The row the keys act on; -1 when none is. */
  index: number;
  /** j and k: the row to move to, already kept inside the list. -1 when `resetKey` changed. */
  onMove: (index: number) => void;
  /** Enter on the current row. */
  onOpen?: (index: number) => void;
  /** Other single keys, e.g. `a`, `/`, `?`. Each gets the current row, or -1. */
  keys?: Record<string, (index: number) => void>;
  enabled?: boolean;
  /** Names the rows on screen (the page and the filters); when it changes no row is current. */
  resetKey?: string;
}

/** j and k: one row down or up, kept inside the list. With no current row, either key starts at the first row. */
function moveRow(
  event: KeyboardEvent,
  { count, index, onMove }: ListKeyboardNavOptions,
) {
  if (count === 0) return;
  let next = 0;
  if (index >= 0) {
    next =
      event.key === "j"
        ? Math.min(index + 1, count - 1)
        : Math.max(index - 1, 0);
  }
  event.preventDefault();
  if (next !== index) onMove(next);
}

/** Enter: opens the current row; with no current row it does nothing. */
function openRow(
  event: KeyboardEvent,
  { count, index, onOpen }: ListKeyboardNavOptions,
) {
  // Enter on a focused link or button keeps its own meaning.
  if (
    event.target instanceof HTMLElement &&
    event.target.closest("a, button, summary, [role='button']")
  )
    return;
  if (!onOpen || index < 0 || index >= count) return;
  event.preventDefault();
  onOpen(index);
}

/** One key press: j and k move, Enter opens, any other key runs the page's own action for it. */
function handleListKey(event: KeyboardEvent, options: ListKeyboardNavOptions) {
  if (event.defaultPrevented) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (listKeysSuspended(event.target)) return;
  const key = event.key;
  if (key === "j" || key === "k") {
    moveRow(event, options);
    return;
  }
  if (key === "Enter") {
    openRow(event, options);
    return;
  }
  const action = options.keys?.[key];
  if (!action) return;
  event.preventDefault();
  action(options.index);
}

/**
 * Keyboard triage for a queue: j and k move through the rows, Enter opens one,
 * and `keys` adds the page's own single-key actions. Keys are ignored while
 * focus is in an input, textarea, select or editable text, while a dialog or
 * menu is open, and when held with Ctrl, Alt or the command key. The page keeps
 * the current row and marks it `aria-current`; a new `resetKey` clears it.
 */
export function useListKeyboardNav(options: ListKeyboardNavOptions) {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  const enabled = options.enabled ?? true;

  // Another page or filter shows other rows: the old position means nothing there.
  const resetKey = options.resetKey;
  const shownKey = useRef(resetKey);
  useEffect(() => {
    if (shownKey.current === resetKey) return;
    shownKey.current = resetKey;
    latest.current.onMove(-1);
  }, [resetKey]);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) =>
      handleListKey(event, latest.current);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
