import Link from "next/link";

/** The line under a "Refund failed" badge: no money moved, and a person has it. */
export function FailedRefundNote({
  status,
  amountText,
  supportHref,
}: {
  status: string;
  amountText: string;
  supportHref: string;
}) {
  if (status !== "FAILED") return null;
  return (
    <span className="block mt-1 max-w-[260px] whitespace-normal text-xs text-muted-foreground">
      We couldn&apos;t return {amountText} to the card or UPI you paid with. Our
      team has it now. If it can&apos;t go back there, we will ask you for a
      bank account or UPI ID in your own name and pay it within 5 working days
      of your answer.{" "}
      <Link
        href={supportHref}
        className="font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground"
      >
        Contact support
      </Link>{" "}
      to follow up.
    </span>
  );
}
