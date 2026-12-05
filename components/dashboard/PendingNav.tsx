"use client";

import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

/** A click that opens the link in a new tab or window leaves this page as it is. */
const isPlainClick = (event: MouseEvent<HTMLAnchorElement>) =>
  event.button === 0 &&
  !event.defaultPrevented &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/**
 * Instant feedback for sibling nav links. A plain click on another item makes
 * it the shown one at once; the real navigation and server render are
 * unchanged, and the new `activeKey` (or back/forward) clears the pending key.
 * `aria-current` must keep following `activeKey`, never `shownKey`.
 */
export function usePendingNav(activeKey: string) {
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  useEffect(() => {
    setPendingKey(null);
  }, [activeKey]);
  useEffect(() => {
    const clear = () => setPendingKey(null);
    globalThis.addEventListener("popstate", clear);
    return () => globalThis.removeEventListener("popstate", clear);
  }, []);
  const isPending = pendingKey !== null && pendingKey !== activeKey;
  return {
    shownKey: isPending ? pendingKey : activeKey,
    isPending,
    onNavClick: (key: string) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (isPlainClick(event)) setPendingKey(key === activeKey ? null : key);
    },
  };
}

/** The server-rendered content, or its skeleton while a click on another item is pending. */
export function PendingSwap({
  isPending,
  fallback,
  children,
}: Readonly<{
  isPending: boolean;
  fallback: ReactNode;
  children?: ReactNode;
}>) {
  return isPending ? fallback : children;
}
