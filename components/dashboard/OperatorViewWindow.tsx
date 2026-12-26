"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

/**
 * Moving between pages of a dashboard does not run its layout again. When an
 * operator's recorded view ends, on the page that is open or by the next one
 * opened, this asks the server for the whole route, and the layout's guard
 * asks for a reason.
 */
export function OperatorViewWindow({ endsAt }: Readonly<{ endsAt: string }>) {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    const left = Date.parse(endsAt) - Date.now();
    if (left <= 0) {
      router.refresh();
      return;
    }
    const timer = setTimeout(() => router.refresh(), left);
    return () => clearTimeout(timer);
  }, [pathname, endsAt, router]);
  return null;
}
