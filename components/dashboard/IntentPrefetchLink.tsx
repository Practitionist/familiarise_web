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
 * A <Link> that never prefetches by being visible: it asks the router to
 * prefetch its route on pointer hover, keyboard focus or touch start. The
 * router's prefetch cache skips a fresh entry and refetches an expired one.
 * A click with no prior prefetch navigates as usual.
 */
export const IntentPrefetchLink = forwardRef<
  HTMLAnchorElement,
  IntentPrefetchLinkProps
>(function IntentPrefetchLink(
  { href, onPointerEnter, onFocus, onTouchStart, ...rest },
  ref,
) {
  const router = useRouter();
  const prefetch = () => router.prefetch(href);
  return (
    <Link
      {...rest}
      ref={ref}
      href={href}
      prefetch={false}
      onPointerEnter={withIntent<PointerEvent<HTMLAnchorElement>>(
        onPointerEnter,
        prefetch,
      )}
      onFocus={withIntent<FocusEvent<HTMLAnchorElement>>(onFocus, prefetch)}
      onTouchStart={withIntent<TouchEvent<HTMLAnchorElement>>(
        onTouchStart,
        prefetch,
      )}
    />
  );
});
