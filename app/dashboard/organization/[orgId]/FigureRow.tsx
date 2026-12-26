import type { ReactNode } from "react";
import Link from "next/link";

/** A ruled row with an amount and a state: beside the text, or on a line of their own on a phone. */
export function FigureRow({
  title,
  href,
  detail,
  figure,
  figureHint,
  badge,
  action,
}: Readonly<{
  title: ReactNode;
  href?: string;
  detail: ReactNode;
  figure: ReactNode;
  figureHint?: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
}>) {
  return (
    <li className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:flex-nowrap sm:px-5">
      <div className="min-w-0 flex-1">
        <div className="break-words text-sm font-medium">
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
        <div className="break-words text-[13px] leading-5 text-muted-foreground">
          {detail}
        </div>
      </div>
      <div className="order-last flex w-full items-center justify-between gap-3 sm:order-none sm:w-auto sm:justify-end">
        <div className="flex items-baseline gap-2 sm:block sm:text-right">
          <div className="text-sm font-semibold tabular-nums">{figure}</div>
          {figureHint && (
            <div className="text-xs tabular-nums text-muted-foreground">
              {figureHint}
            </div>
          )}
        </div>
        {badge}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </li>
  );
}
