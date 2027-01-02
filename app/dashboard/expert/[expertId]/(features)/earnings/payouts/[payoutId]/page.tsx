import { notFound } from "next/navigation";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { payoutMethodLabel } from "@/lib/labels/money-labels";

import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Section, KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readExpertPayoutDetail } from "@/lib/data/expert-payout-detail";
import {
  PAYOUT_ZONE,
  derivePayoutPresentation,
  presentationBadge,
} from "@/lib/dashboard/earnings-state";
import { formatCurrencyAmount } from "@/utils/formatting";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

type PageProps = {
  params: Promise<{ expertId: string; payoutId: string }>;
};

const when = (d: Date) =>
  formatInViewerZone(d, PAYOUT_ZONE, "d MMM yyyy, h:mm a");
const pct = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

function tdsLabel(rateBps: number | null, financialYear: string | null) {
  if (!rateBps) return "TDS deducted";
  const year = financialYear ? `, FY ${financialYear}` : "";
  return `TDS deducted (${pct(rateBps)}${year})`;
}

/**
 * /dashboard/expert/[expertId]/earnings/payouts/[payoutId] — ownership
 * is enforced here and again in the read's WHERE; anything else is a 404.
 */
export default async function PayoutDetailPage({
  params,
}: Readonly<PageProps>) {
  const { expertId, payoutId } = await params;
  await requirePersonalProfileAccess("expert", expertId);

  const payout = await readExpertPayoutDetail({
    payoutId,
    expertProfileId: expertId,
  });
  if (!payout) notFound();

  const money = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  const presentation = derivePayoutPresentation({
    status: payout.status,
    amountPaise: payout.amountPaise,
    tdsAmountPaise: payout.tdsPaise,
    netAmountPaise: payout.netPaise,
    recoveredPaise: payout.recoveredPaise,
    tdsRateAppliedBps: payout.tdsRateBps,
    processedAt: payout.processedAt,
    gatewayUtr: payout.utr,
    submitted: payout.submitted,
    gatewayStatus: payout.gatewayStatus,
    failureReason: payout.failure,
    failureLine: payout.failureLine,
    earlierAccount: payout.earlierAccount,
    attempt: payout.attempt,
    createdAt: payout.createdAt,
  });

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader
        back={{
          href: `/dashboard/expert/${expertId}/earnings`,
          label: "Earnings & payouts",
        }}
        title={`Payout of ${money(payout.netPaise)}`}
        description={presentation.line}
        meta={<StatusBadge {...presentationBadge(presentation)} size="sm" />}
      />

      <Section title="Amounts" variant="card">
        <KeyValueList
          items={[
            { label: "Payout amount", value: money(payout.amountPaise) },
            {
              label: tdsLabel(payout.tdsRateBps, payout.tdsFinancialYear),
              value: money(payout.tdsPaise),
            },
            ...(payout.recoveredPaise > 0
              ? [
                  {
                    label: "Taken back for an earlier refund",
                    value: `−${money(payout.recoveredPaise)}`,
                  },
                ]
              : []),
            {
              label: payout.earlierAccount
                ? "Net to the account you had before"
                : "Net to your account",
              value: money(payout.netPaise),
            },
            { label: "Method", value: payoutMethodLabel(payout.method) },
            ...(payout.utr ? [{ label: "UTR", value: payout.utr }] : []),
          ]}
        />
        {payout.earlierAccount && payout.utr && (
          <p className="mt-3 text-sm text-muted-foreground">
            This payout was already on its way when you changed your account. It
            counts as paid. If you can&apos;t see it there, give that bank the
            UTR above.
          </p>
        )}
      </Section>

      <Section title="Status" variant="card">
        <ol className="space-y-3">
          {payout.timeline.map((step) => (
            <li key={step.label} className="flex gap-3 text-sm">
              <span
                aria-hidden
                className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-foreground"
              />
              <div>
                <p className="text-foreground">{step.label}</p>
                {step.at && (
                  <p className="text-xs text-muted-foreground">
                    {when(step.at)}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="Earnings in this payout" variant="card">
        {payout.earnings.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No earnings are linked to this payout.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {payout.earnings.map((e) => (
              <li
                key={e.id}
                className="flex items-start justify-between gap-3 py-3 text-sm first:pt-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-foreground">{e.offering}</p>
                  <p className="text-xs text-muted-foreground">
                    Paid by client{" "}
                    {formatInViewerZone(
                      e.paymentDate,
                      PAYOUT_ZONE,
                      "d MMM yyyy",
                    )}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="font-medium text-foreground">
                    {money(e.sharePaise)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    of {money(e.grossPaise)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
