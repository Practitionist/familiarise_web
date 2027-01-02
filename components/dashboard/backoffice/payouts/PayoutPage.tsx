"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import {
  AdminOnly,
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  Lines,
  ListRow,
  RecordLayout,
} from "@/components/dashboard/backoffice/record-parts";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useCaseLink, usePaymentView } from "@/hooks/usePaymentView";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import {
  payoutDetailSchema,
  type PayoutDetail,
} from "@/lib/backoffice/payout-detail-schema";
import {
  dailyCapWait,
  HOLD_GATE_WORDS,
  payoutPlace,
} from "@/lib/backoffice/payout-words";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";

import { PauseExpertDialog } from "./PauseExpertDialog";
import {
  PayoutDecisionDialog,
  type PayoutDecision,
} from "./PayoutDecisionDialog";
import { PAYOUTS_QUERY_KEY, PayBy } from "./PayoutsList";
import { payoutQueryKey } from "./payout-facts";
import { SettlePayoutDialog } from "./SettlePayoutDialog";
import { SkipDailyLimitDialog } from "./SkipDailyLimitDialog";

type Earning = PayoutDetail["earnings"][number];
type Asking = PayoutDecision | "settle" | "skip-limit" | "pause" | "resume";

async function fetchPayout(
  payoutId: string,
  view: PaymentViewRequest,
): Promise<PayoutDetail> {
  const res = await fetch(
    `/api/admin/payouts/${encodeURIComponent(payoutId)}`,
    { headers: paymentViewHeaders(view) },
  );
  return readListBody(
    res,
    payoutDetailSchema,
    "This payout could not be loaded.",
  );
}

interface EarningGroup {
  key: string;
  title: string;
  detail: string;
  /** The booking, else the payment behind a product sale. */
  path: string;
  netPaise: number;
}

/** One line per booking or product: a webinar's twenty seats are one thing to read. */
export function groupEarnings(earnings: readonly Earning[]): EarningGroup[] {
  const groups = new Map<string, Earning[]>();
  for (const e of earnings) {
    const key = e.booking?.id ?? e.productTitle ?? e.paymentId;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups].map(([key, items]) => {
    const [first] = items;
    const { booking } = first;
    const payments = new Set(items.map((e) => e.paymentId)).size;
    const who =
      payments === 1
        ? (first.buyer ?? "Removed user")
        : plural(payments, "payment");
    return {
      key,
      title: booking?.title ?? first.productTitle ?? "Record removed",
      detail: `${booking ? SESSION_TYPE_LABEL[booking.type] : "Digital product"} · ${who}`,
      path: booking
        ? `appointments/${booking.id}`
        : `payments/${first.paymentId}`,
      netPaise: items.reduce((sum, e) => sum + e.netPaise, 0),
    };
  });
}

/** Why it needs a person, or what happened to it since. */
function WhatHappened({ payout }: Readonly<{ payout: PayoutDetail }>) {
  const { expert, account } = payout;
  const waiting = payout.status === "PENDING" || payout.status === "APPROVED";
  const brakes = (
    <>
      {waiting && payout.payoutsStopped && (
        <PanelRow
          title="All payouts are stopped"
          detail="Nothing goes out to anyone until an admin starts them again."
        />
      )}
      {waiting && expert.pausedAt && (
        <PanelRow
          title="Payouts to this expert are paused"
          detail={
            <>
              Since <OperatorTime value={expert.pausedAt} />. It can’t be
              approved or sent until an admin starts them again.
            </>
          }
        />
      )}
      {waiting && account?.frozenAt && (
        <PanelRow
          title="This bank account is frozen"
          detail={
            <>
              Since <OperatorTime value={account.frozenAt} />. Nothing is sent
              to it until an admin lifts that.
            </>
          }
        />
      )}
      {payout.dailyCaps.map((over) => {
        const { name, limit, sent, until } = dailyCapWait(payout, over);
        return (
          <PanelRow
            key={over.cap}
            title={`It would pass ${name.charAt(0).toLowerCase()}${name.slice(1)}`}
            detail={`The limit is ${limit}. ${sent}${until}`}
          />
        );
      })}
    </>
  );
  if (payout.status === "PENDING") {
    const everyOneWaits =
      payout.autoApproveLimitPaise === 0 ? ", so every payout waits" : "";
    const autoLimit = `Today that limit is ${rupees(payout.autoApproveLimitPaise)}${everyOneWaits}.`;
    return (
      <Panel title="Why it needs a person">
        <PanelRows>
          {brakes}
          {payout.holdGates.map((gate) => (
            <PanelRow
              key={gate}
              title={HOLD_GATE_WORDS[gate].short}
              detail={
                gate === "ABOVE_AUTO_LIMIT"
                  ? autoLimit
                  : HOLD_GATE_WORDS[gate].check
              }
            />
          ))}
          {payout.holdGates.length === 0 && (
            <PanelRow
              title="No reason was recorded for this one"
              detail="It still waits for an admin’s yes."
            />
          )}
        </PanelRows>
      </Panel>
    );
  }
  return (
    <Panel title="What happened">
      <PanelRows>
        {brakes}
        <PanelRow
          title="Made"
          detail={<OperatorTime value={payout.createdAt} />}
        />
        {payout.approvedAt && (
          <PanelRow
            title={`Approved by ${payout.approvedBy ?? "the system, inside the limits"}`}
            detail={<OperatorTime value={payout.approvedAt} />}
          />
        )}
        {payout.dailyCapBypassedAt && (
          <PanelRow
            title={`${payout.dailyCapBypassedBy ?? "An admin"} let it go over the day’s limit`}
            detail={<OperatorTime value={payout.dailyCapBypassedAt} />}
          />
        )}
        {payout.sendStartedAt && (
          <PanelRow
            title="We asked Razorpay to pay it"
            detail={<OperatorTime value={payout.sendStartedAt} />}
          />
        )}
        {payout.needsReconciliationAt && (
          <PanelRow
            title="No clear answer came back"
            detail="It may or may not have been paid. Look in Razorpay before anyone sends it again."
          />
        )}
        {payout.processedAt && (
          <PanelRow
            title="Paid"
            detail={
              <>
                <OperatorTime value={payout.processedAt} />
                {payout.gatewayUtr && ` · bank reference ${payout.gatewayUtr}`}
              </>
            }
          />
        )}
        {["FAILED", "CANCELLED", "REVERSED"].includes(payout.status) && (
          <PanelRow
            title={payoutPlace(payout).label}
            detail={
              <>
                {payout.failedAt && (
                  <>
                    <OperatorTime value={payout.failedAt} />
                    {" · "}
                  </>
                )}
                {payout.failureReason ?? "No reason was recorded"}
              </>
            }
          />
        )}
      </PanelRows>
    </Panel>
  );
}

function SumRow({
  title,
  amount,
  strong = false,
}: Readonly<{ title: string; amount: string; strong?: boolean }>) {
  return (
    <PanelRow
      title={<span className={strong ? "font-semibold" : ""}>{title}</span>}
      status={
        <span
          className={`text-sm tabular-nums ${strong ? "font-semibold" : "font-medium"}`}
        >
          {amount}
        </span>
      }
    />
  );
}

/** What the payout is made of, down to what was sent; before that, only what is certain. */
function WhatsInIt({
  payout,
  basePath,
  children,
}: Readonly<{
  payout: PayoutDetail;
  basePath: string;
  children?: React.ReactNode;
}>) {
  const keepCase = useCaseLink();
  const { recoveredPaise, tdsPaise, tdsCreditPaise, sentPaise } = payout;
  const groups = groupEarnings(payout.earnings);
  const left = payout.earningsTotal - payout.earnings.length;
  return (
    <Panel title="What’s in it" count={plural(payout.earningsTotal, "earning")}>
      <PanelRows>
        {groups.map((group) => (
          <ListRow
            roomy
            key={group.key}
            href={keepCase(`${basePath}/${group.path}`)}
            title={group.title}
            detail={group.detail}
            meta={
              <span className="text-sm font-medium tabular-nums">
                {rupees(group.netPaise)}
              </span>
            }
          />
        ))}
        {payout.earningsTotal === 0 && (
          <PanelRow
            title="Its earnings have moved on"
            detail="They went back to waiting, and a later payout takes them."
          />
        )}
        {left > 0 && <PanelRow title={`And ${plural(left, "more earning")}`} />}
        {recoveredPaise > 0 && (
          <SumRow
            title="Less what they owed us"
            amount={`−${rupees(recoveredPaise)}`}
          />
        )}
        {sentPaise !== null && tdsPaise > 0 && (
          <SumRow
            title="Less the tax we hold back (TDS)"
            amount={`−${rupees(tdsPaise)}`}
          />
        )}
        {sentPaise !== null && tdsCreditPaise > 0 && (
          <SumRow
            title="Tax we held back too much, returned"
            amount={rupees(tdsCreditPaise)}
          />
        )}
        {sentPaise === null ? (
          <SumRow
            title="Before tax, which is worked out when it’s sent"
            amount={rupees(payout.amountPaise - recoveredPaise)}
            strong
          />
        ) : (
          <SumRow
            title={
              payout.status === "COMPLETED"
                ? "They got"
                : "What we asked the bank to pay"
            }
            amount={rupees(sentPaise)}
            strong
          />
        )}
      </PanelRows>
      {children}
    </Panel>
  );
}

/** What is true now of money meant for an account the expert has since replaced. */
function earlierAccountLine(payout: PayoutDetail): string {
  if (payout.status === "COMPLETED") {
    return payout.gatewayUtr
      ? "It counts as paid: give them the bank reference, and never pay it again."
      : "It counts as paid: never pay it again. No bank reference has reached us yet.";
  }
  if (["FAILED", "CANCELLED", "REVERSED"].includes(payout.status)) {
    return payout.moneyWaiting
      ? "Nothing more is sent there. The money joins their next weekly payout, to their current account once its 48-hour wait is over."
      : "Nothing more is sent there. The money has moved on since.";
  }
  return payout.sendStartedAt
    ? "If it lands there, it counts as paid; if the bank sends it back, it goes to their current account."
    : "It was made before they changed their account.";
}

function GoesTo({ payout }: Readonly<{ payout: PayoutDetail }>) {
  const { account, names } = payout;
  const endsIn = account?.last4 ? `, ends in ${account.last4}` : "";
  return (
    <Panel title="Goes to">
      {account ? (
        <Lines
          items={[
            account.upiId
              ? ["UPI address", account.upiId]
              : [
                  "Bank account",
                  `${account.bankName ?? "Bank not recorded"}${endsIn}`,
                ],
            !account.isCurrent && [
              "Not their account now",
              earlierAccountLine(payout),
            ],
            names && ["Name at the bank", names.atBank ?? "Not shared"],
            names && ["Name on their PAN", names.onPan ?? "Not given"],
            [
              "Last changed",
              account.changedAt ? (
                <OperatorTime value={account.changedAt} kind="date" />
              ) : (
                "No change recorded"
              ),
            ],
          ]}
        />
      ) : (
        <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">
          The account it was made for has been removed.
        </p>
      )}
    </Panel>
  );
}

function ExpertSoFar({
  payout,
  basePath,
  onPause,
}: Readonly<{
  payout: PayoutDetail;
  basePath: string;
  /** Absent for a viewer who may not pause payouts. */
  onPause?: (pause: boolean) => void;
}>) {
  const keepCase = useCaseLink();
  const { expert } = payout;
  return (
    <Panel
      title="The expert"
      action={
        onPause && (
          <Button
            variant="ghost"
            onClick={() => onPause(expert.pausedAt === null)}
          >
            {expert.pausedAt ? "Start payouts again" : "Pause payouts"}
          </Button>
        )
      }
    >
      <Lines
        items={[
          [
            "Person",
            <Link
              key="person"
              href={keepCase(`${basePath}/users/${expert.userId}`)}
              className="font-medium underline underline-offset-4"
            >
              Open their page
            </Link>,
          ],
          [
            "Payouts that arrived",
            expert.paidBefore === 0 ? "None" : String(expert.paidBefore),
          ],
          expert.largestBeforePaise !== null && [
            "Largest of them",
            rupees(expert.largestBeforePaise),
          ],
          ["Payouts to them", expert.pausedAt ? "Paused" : "Running"],
        ]}
      />
    </Panel>
  );
}

/** One payout to an expert: why it waits, what is in it, where it goes, and the decision on it. */
export function PayoutPage({
  payoutId,
  livePayoutsEnabled,
}: Readonly<{ payoutId: string; livePayoutsEnabled: boolean }>) {
  const { basePath, can } = useBackofficeCapability();
  const canManage = can("payouts.manage");
  const [asking, setAsking] = useState<Asking | null>(null);
  const view = usePaymentView();
  const query = useQuery({
    queryKey: [...payoutQueryKey(payoutId), view.viewId],
    queryFn: () => fetchPayout(payoutId, view),
    staleTime: 15_000,
  });
  const payout = query.data;
  if (!payout) {
    return query.isError ? (
      <ErrorState
        title="This payout could not be loaded"
        onRetry={() => void query.refetch()}
        variant="page"
      />
    ) : (
      <div className="space-y-6">
        <PageHeader title="Payout" />
        <PanelRowsSkeleton />
        <PanelRowsSkeleton rows={4} />
      </div>
    );
  }

  const name = payout.expert.name ?? "Removed user";
  const pending = payout.status === "PENDING";
  const parked =
    payout.status === "PROCESSING" && payout.needsReconciliationAt !== null;
  const close = () => setAsking(null);
  const invalidate = [[PAYOUTS_QUERY_KEY], payoutQueryKey(payout.id)];
  let actions = null;
  if (canManage && pending)
    actions = (
      <>
        <Button
          variant="outline"
          className="min-h-10"
          onClick={() => setAsking("reject")}
        >
          Reject
        </Button>
        <Button className="min-h-10" onClick={() => setAsking("approve")}>
          Approve
        </Button>
      </>
    );
  else if (canManage && parked)
    actions = (
      <Button className="min-h-10" onClick={() => setAsking("settle")}>
        Sort it out
      </Button>
    );
  else if (canManage && payout.dailyCaps.length > 0)
    actions = (
      <Button className="min-h-10" onClick={() => setAsking("skip-limit")}>
        Let it go over the limit
      </Button>
    );

  return (
    <>
      <PageHeader
        title={`${name}, ${rupees(payout.amountPaise)}`}
        breadcrumbs={recordCrumbs("payout", basePath, name)}
        meta={
          <>
            <StatusBadge {...payoutPlace(payout)} />
            {payout.isInstant && (
              <StatusBadge label="Asked for early" tone="neutral" />
            )}
            <PayBy payout={payout} />
            <CopyId value={payout.id} label="payout number" />
          </>
        }
        actions={actions}
      />
      <RecordLayout
        side={
          <>
            <GoesTo payout={payout} />
            <ExpertSoFar
              payout={payout}
              basePath={basePath}
              onPause={
                canManage
                  ? (pause) => setAsking(pause ? "pause" : "resume")
                  : undefined
              }
            />
          </>
        }
      >
        <WhatHappened payout={payout} />
        <WhatsInIt payout={payout} basePath={basePath}>
          {!canManage && pending && (
            <AdminOnly>
              Only an admin can approve or reject a payout. If {name} asks, tell
              them it’s waiting for approval.
            </AdminOnly>
          )}
          {!canManage && payout.dailyCaps.length > 0 && (
            <AdminOnly>
              Only an admin can let a payout go over the day’s limit. If {name}{" "}
              asks, tell them it’s approved and not sent yet.
            </AdminOnly>
          )}
        </WhatsInIt>
      </RecordLayout>
      {(asking === "approve" || asking === "reject") && (
        <PayoutDecisionDialog
          payout={payout}
          decision={asking}
          livePayoutsEnabled={livePayoutsEnabled}
          onClose={close}
        />
      )}
      {asking === "settle" && (
        <SettlePayoutDialog
          rail="expert"
          payout={{
            id: payout.id,
            payee: name,
            amountPaise: payout.amountPaise,
            startedAt: payout.sendStartedAt ?? payout.approvedAt,
          }}
          invalidate={invalidate}
          onClose={close}
        />
      )}
      {asking === "skip-limit" && (
        <SkipDailyLimitDialog
          payout={payout}
          livePayoutsEnabled={livePayoutsEnabled}
          onClose={close}
        />
      )}
      {(asking === "pause" || asking === "resume") && (
        <PauseExpertDialog
          expert={{ profileId: payout.expert.profileId, name }}
          pause={asking === "pause"}
          invalidate={[...invalidate, ["payout-controls"]]}
          onClose={close}
        />
      )}
    </>
  );
}
