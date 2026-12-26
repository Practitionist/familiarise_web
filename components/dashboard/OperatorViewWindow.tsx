"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

/**
 * Moving between pages of a dashboard does not run its layout again. Once an
 * operator's recorded view has ended, the next page opened here asks the
 * server for the whole route, and the layout's guard asks for a reason.
 */
export function OperatorViewWindow({ endsAt }: Readonly<{ endsAt: string }>) {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (Date.now() >= Date.parse(endsAt)) router.refresh();
  }, [pathname, endsAt, router]);
  return null;
}
