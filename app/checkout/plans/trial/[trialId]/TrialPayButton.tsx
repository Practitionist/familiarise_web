"use client";

import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { isExternalPayHref } from "@/lib/payments/pay-link-href";

/**
 * Hands off to the trial's pay target. #1775 P-1 — a Razorpay order resolves
 * to our pay page (`/checkout/pay/<paymentId>`), which opens the existing
 * order in the gateway sheet; only a hosted https link opens a new tab.
 */
export function TrialPayButton({ href }: { href: string }) {
  const router = useRouter();
  return (
    <Button
      className="min-h-12 w-full"
      onClick={() => {
        if (isExternalPayHref(href)) {
          window.open(href, "_blank", "noopener,noreferrer");
          return;
        }
        router.push(href);
      }}
    >
      Pay to confirm
    </Button>
  );
}
