/** One organisation as a row that opens it, used by Overview and Spend. */
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { PanelRow } from "@/components/dashboard/Panel";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { getInitials } from "@/utils/formatting";

export function OrgRow({
  href,
  name,
  logo,
  detail,
  aside,
}: Readonly<{
  href: string;
  name: string;
  logo?: string | null;
  detail: ReactNode;
  /** A status or figure at the right. */
  aside?: ReactNode;
}>) {
  return (
    <PanelRow
      className="relative min-h-16 pr-12 hover:bg-muted/50 sm:pr-12"
      leading={
        <Avatar className="h-9 w-9 rounded-lg" aria-hidden>
          {logo && <AvatarImage src={logo} alt="" className="object-cover" />}
          <AvatarFallback className="rounded-lg text-xs">
            {getInitials(name)}
          </AvatarFallback>
        </Avatar>
      }
      title={
        <Link
          href={href}
          className="rounded-sm after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {name}
        </Link>
      }
      detail={detail}
      status={
        <>
          {aside}
          <ChevronRight
            className="absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
        </>
      }
    />
  );
}
