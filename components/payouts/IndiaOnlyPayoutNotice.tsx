/**
 * The platform accepts learners worldwide and pays experts in India only.
 *
 * Those two halves are genuinely different and are constantly conflated, so
 * this component says both in one place rather than letting each surface
 * paraphrase it. Buyers anywhere can pay — Razorpay accepts international
 * cards, converts at the buyer's bank and settles INR. Experts are a
 * different matter: paying someone outside India means Section 195 withholding,
 * treaty relief against a tax residency certificate, and a Form 15CA/15CB
 * filing per remittance, and RazorpayX cannot pay a foreign bank account at
 * all. `processSinglePayout` therefore refuses a non-resident payout outright.
 *
 * This exists so an expert learns that before building a profile, not after
 * earning money they cannot withdraw.
 */
import { Info } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export function IndiaOnlyPayoutNotice({
  variant = "full",
  className,
}: {
  /**
   * `full` for onboarding, where the reader is deciding whether to sign up at
   * all. `compact` for surfaces where they have already joined and just need
   * the payout constraint restated.
   */
  variant?: "full" | "compact";
  className?: string;
}) {
  if (variant === "compact") {
    return (
      <p
        className={`text-xs text-muted-foreground ${className ?? ""}`}
        data-testid="india-only-payout-notice"
      >
        <Info className="mr-1 inline h-3 w-3 align-[-2px]" />
        Payouts are made to Indian bank accounts only. You can be booked and
        paid for by clients anywhere in the world.
      </p>
    );
  }

  return (
    <Alert
      className={`rounded-2xl border-amber-300 bg-amber-50 text-amber-950 ${className ?? ""}`}
      data-testid="india-only-payout-notice"
    >
      <AlertTitle className="text-base font-bold">
        You need an Indian bank account to be paid
      </AlertTitle>
      <AlertDescription className="space-y-2 text-[0.9375rem]">
        <p>
          Learners can book and pay you from anywhere: international cards are
          accepted and the money is settled in INR. We can only pay you into an
          Indian account, and we take TDS (Section 194-O), which applies to
          people resident in India.
        </p>
        <p>
          We can’t yet pay experts who live outside India. If you can’t receive
          INR into an Indian account, please wait to sign up until we announce
          it.
        </p>
      </AlertDescription>
    </Alert>
  );
}
