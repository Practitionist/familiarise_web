"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useLinkStatus } from "next/link";
import type { LucideIcon } from "lucide-react";

import { LinkPendingIcon } from "@/components/ui/NavLink";

/** Below this a navigation feels instant, so the pending hint stays hidden. */
export const PENDING_HINT_DELAY_MS = 100;

interface PendingTarget {
  /** The active key the click happened on; the target is stale once it moves. */
  from: string;
  key: string;
}

/** A click that opens the link in a new tab or window leaves this page as it is. */
const isPlainClick = (event: MouseEvent<HTMLElement>) =>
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
  const [pending, setPending] = useState<PendingTarget | null>(null);
  useEffect(() => {
    setPending(null);
  }, [activeKey]);
  useEffect(() => {
    const clear = () => setPending(null);
    globalThis.addEventListener("popstate", clear);
    return () => globalThis.removeEventListener("popstate", clear);
  }, []);
  const isPending =
    pending !== null && pending.from === activeKey && pending.key !== activeKey;
  const onNavClick = useCallback(
    (key: string) => (event: MouseEvent<HTMLElement>) => {
      if (isPlainClick(event)) {
        setPending(key === activeKey ? null : { from: activeKey, key });
      }
    },
    [activeKey],
  );
  /** Drops `key` once its own navigation has ended, whatever the route did. */
  const settle = useCallback(
    (key: string) =>
      setPending((current) => (current?.key === key ? null : current)),
    [],
  );
  return {
    shownKey: isPending ? pending.key : activeKey,
    isPending,
    onNavClick,
    settle,
  };
}

export type PendingNavState = ReturnType<typeof usePendingNav>;

const PendingNavContext = createContext<PendingNavState | null>(null);

export const PendingNavProvider = PendingNavContext.Provider;

export function usePendingNavContext(): PendingNavState | null {
  return useContext(PendingNavContext);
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

/** True once `pending` has lasted `delayMs`; false again the moment it ends. */
function useDelayedFlag(pending: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!pending) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(timer);
  }, [pending, delayMs]);
  return pending && elapsed;
}

/**
 * The item's icon, swapping to the spinner only after the navigation has been
 * pending for ~100 ms. Same box either way, so nothing shifts. MUST be a
 * descendant of the <Link> it reports on.
 */
export function DelayedLinkPendingIcon({
  Icon,
  className,
  onSettled,
}: Readonly<{
  Icon: LucideIcon;
  className?: string;
  /** Called when this link's navigation ends, whatever the pathname did. */
  onSettled?: () => void;
}>) {
  const { pending } = useLinkStatus();
  const showSpinner = useDelayedFlag(pending, PENDING_HINT_DELAY_MS);

  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) onSettled?.();
    wasPending.current = pending;
  }, [pending, onSettled]);

  if (!showSpinner) {
    return className ? (
      <Icon className={className} />
    ) : (
      <Icon className="h-5 w-5 flex-shrink-0" />
    );
  }
  return <LinkPendingIcon Icon={Icon} className={className} />;
}
