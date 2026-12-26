import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

/** A whole row that opens where it comes from. */
export function LinkRow({
  href,
  title,
  detail,
  children,
}: Readonly<{
  href: string;
  title: ReactNode;
  detail: ReactNode;
  /** A meter or status at the right, under the text on a phone. */
  children?: ReactNode;
}>) {
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-nowrap sm:px-5"
      >
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium">{title}</span>
          <span className="block break-words text-[13px] leading-5 text-muted-foreground">
            {detail}
          </span>
        </span>
        {children && (
          <span className="order-last w-full sm:order-none sm:w-auto">
            {children}
          </span>
        )}
        <ChevronRight
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      </Link>
    </li>
  );
}
