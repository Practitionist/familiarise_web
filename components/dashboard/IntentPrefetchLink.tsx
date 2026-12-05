"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type FocusEvent,
  type PointerEvent,
  type TouchEvent,
} from "react";

/** Hrefs already prefetched on intent in this page view, shared by every nav. */
const prefetchedOnIntent = new Set<string>();

/** Runs the caller's handler, then `next`; keeps handlers a wrapper like Tooltip passes down. */
const withIntent =
  <E,>(own: ((event: E) => void) | undefined, next: () => void) =>
  (event: E) => {
    own?.(event);
    next();
  };

type IntentPrefetchLinkProps = Omit<
  ComponentPropsWithoutRef<typeof Link>,
  "href" | "prefetch"
> & { href: string };

/**
 * A <Link> that never prefetches by being visible: it prefetches its own route
 * once per page view, on pointer hover, keyboard focus or touch start. A click
 * with no prior prefetch navigates as usual.
 */
export const IntentPrefetchLink = forwardRef<
  HTMLAnchorElement,
  IntentPrefetchLinkProps
>(function IntentPrefetchLink(
  { href, onPointerEnter, onFocus, onTouchStart, ...rest },
  ref,
) {
  const router = useRouter();
  const prefetchOnce = () => {
    if (prefetchedOnIntent.has(href)) return;
    prefetchedOnIntent.add(href);
    router.prefetch(href);
  };
  return (
    <Link
      {...rest}
      ref={ref}
      href={href}
      prefetch={false}
      onPointerEnter={withIntent<PointerEvent<HTMLAnchorElement>>(
        onPointerEnter,
        prefetchOnce,
      )}
      onFocus={withIntent<FocusEvent<HTMLAnchorElement>>(onFocus, prefetchOnce)}
      onTouchStart={withIntent<TouchEvent<HTMLAnchorElement>>(
        onTouchStart,
        prefetchOnce,
      )}
    />
  );
});
