import type { Metadata } from "next";
import { Suspense } from "react";

import { AuthCardSkeleton } from "@/app/auth/AuthCardSkeleton";
import { RecoverSecondFactor } from "./RecoverSecondFactor";

// The address carries a single-use token: no referrer leaves with it.
export const metadata: Metadata = {
  title: "Reset two-factor sign-in",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened from the recovery email; only its button changes anything. */
export default function RecoverSecondFactorPage() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <RecoverSecondFactor />
    </Suspense>
  );
}
