import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthCardSkeleton } from "@/app/auth/AuthCardSkeleton";
import { UndoEmailChange } from "./UndoEmailChange";

// The address may carry a single-use token: no referrer leaves with it.
export const metadata: Metadata = {
  title: "Undo a change of email",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened from the notice to a replaced address, then from the link mailed to it; only its buttons change anything. */
export default function UndoEmailChangePage() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <UndoEmailChange />
    </Suspense>
  );
}
