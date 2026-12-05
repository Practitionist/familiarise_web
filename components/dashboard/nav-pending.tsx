"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useLinkStatus } from "next/link";
import type { LucideIcon } from "lucide-react";

import { LinkPendingIcon } from "@/components/ui/NavLink";

/** Below this a navigation feels instant, so the pending hint stays hidden. */
export const PENDING_HINT_DELAY_MS = 100;

interface PendingTarget {
  /** The pathname the click happened on; the target is stale once it moves. */
  from: string;
  target: string;
}

interface NavPendingValue {
  /** The clicked item's path while its navigation is in flight, else the real one. */
  pathname: string;
  begin: (target: string) => void;
  settle: (target: string) => void;
}

const NavPendingContext = createContext<NavPendingValue | null>(null);

export const NavPendingProvider = NavPendingContext.Provider;

export function useNavPending(): NavPendingValue | null {
  return useContext(NavPendingContext);
}

/**
 * Owns the clicked-but-not-yet-rendered target for one nav surface. It is
 * dropped when the real pathname changes and on back/forward.
 */
export function useNavPendingState(pathname: string): NavPendingValue {
  const [pending, setPending] = useState<PendingTarget | null>(null);

  useEffect(() => {
    setPending(null);
  }, [pathname]);

  useEffect(() => {
    const clear = () => setPending(null);
    window.addEventListener("popstate", clear);
    return () => window.removeEventListener("popstate", clear);
  }, []);

  const begin = useCallback(
    (target: string) => setPending({ from: pathname, target }),
    [pathname],
  );
  const settle = useCallback(
    (target: string) =>
      setPending((current) => (current?.target === target ? null : current)),
    [],
  );

  const effective =
    pending && pending.from === pathname ? pending.target : pathname;
  return useMemo(
    () => ({ pathname: effective, begin, settle }),
    [effective, begin, settle],
  );
}

/** A plain left click that the browser would handle as an in-page navigation. */
export function isPlainLeftClick(event: MouseEvent<HTMLElement>): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
  );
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
