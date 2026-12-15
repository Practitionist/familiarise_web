import { formatOperatorInstant } from "@/lib/time/operator-zone";
import type { PaymentDigitalProductPurchase } from "@/types/payments";

/** How many file links a digital product buyer was issued (not bytes delivered); shown, never enforced. */
export function downloadEvidenceText(
  purchase: PaymentDigitalProductPurchase,
): string {
  const count = purchase._count.downloads;
  if (count === 0 || !purchase.firstDownloadedAt)
    return "No file link issued yet";
  const first = formatOperatorInstant(purchase.firstDownloadedAt);
  return `File link issued ${count} ${count === 1 ? "time" : "times"}, first at ${first}`;
}

export function DownloadEvidence({
  purchase,
}: Readonly<{ purchase: PaymentDigitalProductPurchase }>) {
  return (
    <p className="text-sm">
      <span className="font-medium">{purchase.product.title}</span>
      {" · "}
      {downloadEvidenceText(purchase)}
    </p>
  );
}
