import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import type { DisputeEvidenceView } from "@/lib/backoffice/dispute-evidence";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * What was sent to the gateway, one item per kind of document. The gateway
 * keeps the files, so each is named by its document id; a stored value with no
 * known meaning follows as a plain line.
 */
export function DisputeEvidenceList({
  evidence,
  currency,
}: Readonly<{ evidence: DisputeEvidenceView; currency: string }>) {
  const empty =
    evidence.items.length === 0 &&
    evidence.other.length === 0 &&
    !evidence.note;
  if (empty) {
    return (
      <p className="text-sm text-muted-foreground">
        No documents or note are recorded for this submission.
      </p>
    );
  }
  return (
    <div className="space-y-4 text-sm">
      {evidence.savedAt && (
        <p className="text-muted-foreground">
          {evidence.draft ? "Draft saved " : "Sent "}
          <OperatorTime value={evidence.savedAt} />
        </p>
      )}
      {evidence.note && (
        <div>
          <p className="text-muted-foreground">Note</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {evidence.note}
          </p>
        </div>
      )}
      {evidence.amountPaise !== null && (
        <p>
          <span className="text-muted-foreground">Amount contested </span>
          <span className="tabular-nums">
            {formatCurrencyAmount(evidence.amountPaise, currency)}
          </span>
        </p>
      )}
      {evidence.items.length > 0 && (
        <ul className="divide-y divide-border rounded-md border">
          {evidence.items.map((item) => (
            <li key={item.kind} className="space-y-1 p-3">
              <p className="font-medium">{item.kind}</p>
              <ul className="space-y-1">
                {item.documentIds.map((id) => (
                  <li key={id}>
                    <CopyId value={id} label="document id" />
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {evidence.other.length > 0 && (
        <ul className="space-y-1">
          {evidence.other.map((line) => (
            <li key={line.label} className="[overflow-wrap:anywhere]">
              <span className="text-muted-foreground">{line.label}: </span>
              {line.value}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
