import type { ReactNode } from "react";

import { Note } from "@/components/dashboard/form/parts";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import type { BillingSummary } from "./billing-api";

const inr = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** What starts bookings again: paying the wallet debt, the invoices, or both, or hearing what the bank took. */
function howToPay(
  owed: NonNullable<BillingSummary["disputePause"]>,
  paysFromWallet: boolean,
): string {
  const steps: string[] = [];
  const byTransfer = owed.walletPaise > 0 && !paysFromWallet;
  if (owed.walletPaise > 0) {
    steps.push(
      byTransfer
        ? `send us ${inr(owed.walletPaise)} by bank transfer`
        : `add ${inr(owed.walletPaise)} to your wallet`,
    );
  }
  if (owed.invoiceNumbers.length > 0) {
    steps.push(
      `pay ${owed.invoiceNumbers.length === 1 ? "invoice" : "invoices"} ${owed.invoiceNumbers.join(", ")}`,
    );
  }
  if (steps.length === 0) {
    return "They start again by themselves if it took nothing, or once you’ve paid what it took.";
  }
  return `To start them again, ${steps.join(" and ")}.${byTransfer ? " Ask us where to send it." : ""}${owed.awaitingAmount ? " Your bank also closed another dispute and hasn’t told us yet how much it took back." : ""}`;
}

/** Why they are paused: money the bank took back, or a dispute it closed without saying how much. */
const pausedBecause = (pause: NonNullable<BillingSummary["disputePause"]>) =>
  pause.walletPaise > 0 || pause.invoiceNumbers.length > 0
    ? "Your bank took back money you had paid us, so new bookings are paused."
    : "Your bank closed a dispute about a payment and hasn’t told us yet how much it took back, so new bookings are paused.";

/** What stops bookings on the organisation's money right now, and what starts them again. */
export function PaymentsHeld({
  walletFrozen,
  dunningSuspended,
  walletHeldPaise,
  walletPracticePaise,
  disputePause,
  fundingSource,
  help,
}: Readonly<{
  walletFrozen: boolean;
  dunningSuspended: boolean;
  walletHeldPaise: number;
  /** Topped up before our payments went live: no booking may spend it. */
  walletPracticePaise: number;
  disputePause: BillingSummary["disputePause"];
  /** Only an organisation paying from its wallet can add money to it. */
  fundingSource: BillingSummary["fundingSource"];
  /** A way to reach us: only we can finish a balance check, or say where to send a transfer. */
  help: ReactNode;
}>) {
  const paysFromWallet = fundingSource === "WALLET";
  return (
    <>
      {walletFrozen && (
        <Note action={help}>
          <strong className="font-semibold">
            We’re checking your wallet balance.
          </strong>{" "}
          Members can’t book from the wallet until we’ve finished.
        </Note>
      )}
      {dunningSuspended && (
        <Note tone="error">
          <strong className="font-semibold">
            Bookings on programs are paused.
          </strong>{" "}
          They start again once the late invoice is paid.
        </Note>
      )}
      {disputePause && (
        <Note
          tone="error"
          action={disputePause.walletPaise > 0 && !paysFromWallet && help}
        >
          <strong className="font-semibold">
            {pausedBecause(disputePause)}
          </strong>{" "}
          {howToPay(disputePause, paysFromWallet)} Sessions already booked still
          happen.
        </Note>
      )}
      {walletPracticePaise > 0 && (
        <Note action={help}>
          <strong className="font-semibold">
            {inr(walletPracticePaise)} in your wallet is practice money.
          </strong>{" "}
          It was added before our payments went live, so it can’t pay for a
          booking. Money you add now can.
        </Note>
      )}
      {walletHeldPaise > 0 && (
        <Note action={help}>
          <strong className="font-semibold">
            {inr(walletHeldPaise)} in your wallet is on hold.
          </strong>{" "}
          Someone told your bank a top-up was wrong. You can use it again if
          your bank takes nothing back.
        </Note>
      )}
    </>
  );
}
