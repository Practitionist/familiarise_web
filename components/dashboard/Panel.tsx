import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

export interface PanelProps {
  title?: ReactNode;
  headingLevel?: 2 | 3;
  /** A count or short fact set lighter after the title. */
  count?: ReactNode;
  /** Right of the title: a link to the full list, or one action. */
  action?: ReactNode;
  /** Text or fields need the inner padding; ruled rows run edge to edge. */
  padded?: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
}

/** A titled block of ruled rows, the one surface of the dashboard pages. */
export function Panel({
  title,
  headingLevel = 2,
  count,
  action,
  padded = false,
  children,
  className,
  id,
}: Readonly<PanelProps>) {
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <section
      id={id}
      className={cn(
        "min-w-0 rounded-xl border border-border bg-card shadow-elevation-1",
        className,
      )}
    >
      {title && (
        <div className="flex min-h-[52px] items-center justify-between gap-3 border-b border-border px-4 py-2 sm:px-5">
          <Heading className="min-w-0 break-words font-semibold text-foreground">
            {title}
            {count !== undefined && count !== null && (
              <span className="ml-2 font-normal tabular-nums text-muted-foreground">
                {count}
              </span>
            )}
          </Heading>
          {action && <div className="shrink-0">{action}</div>}
        </div>
      )}
      <div className={cn(padded && "p-4 sm:p-5")}>{children}</div>
    </section>
  );
}

/** "All recordings ›": from a panel to the page that holds the full list. */
export function PanelLink({
  href,
  children,
}: Readonly<{ href: string; children: ReactNode }>) {
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-sm text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
      <ChevronRight className="h-4 w-4" aria-hidden />
    </Link>
  );
}

export function PanelRows({
  children,
  className,
}: Readonly<{ children: ReactNode; className?: string }>) {
  return (
    <ul className={cn("divide-y divide-border", className)}>{children}</ul>
  );
}

export interface PanelRowProps {
  title: ReactNode;
  /** Makes the title a link to the thing the row names. */
  href?: string;
  /** Facts under the title. */
  detail?: ReactNode;
  /** An icon or avatar before the text. */
  leading?: ReactNode;
  status?: ReactNode;
  /** The row's buttons; the first is the main one. */
  actions?: ReactNode;
  className?: string;
}

/** One thing in a panel: what it is, a line of facts, its status and buttons. */
export function PanelRow({
  title,
  href,
  detail,
  leading,
  status,
  actions,
  className,
}: Readonly<PanelRowProps>) {
  return (
    <li
      className={cn(
        "flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-5",
        className,
      )}
    >
      {leading && <span className="shrink-0">{leading}</span>}
      <div className="min-w-0 flex-1 basis-40">
        <div className="break-words text-sm font-medium text-foreground">
          {href ? (
            <Link
              href={href}
              className="rounded-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {title}
            </Link>
          ) : (
            title
          )}
        </div>
        {detail && (
          <div className="text-[13px] leading-5 text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {status && <div className="shrink-0">{status}</div>}
      {actions && (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </li>
  );
}
