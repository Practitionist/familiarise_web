"use client";

import type { ExpertVerificationStatus } from "@prisma/client";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Lines,
  ListRow,
  RecordLayout,
  RowsLoading,
} from "@/components/dashboard/backoffice/record-parts";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { usePaymentView } from "@/hooks/usePaymentView";
import {
  forCase,
  paymentViewHeaders,
} from "@/lib/backoffice/payment-view-request";
import { formatPerson } from "@/lib/backoffice/person";
import type { User360Expert } from "@/lib/backoffice/user-360-schemas";
import { expertVerificationStatus } from "@/lib/labels/backoffice-labels";
import { payoutStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  COLLABORATION_STATUS,
  getVerificationStatusBadge,
} from "./expert-labels";
import { ExpertDebtRow, FrozenPayouts } from "./ExpertMoney";
import { ExpertPanSection } from "./ExpertPanSection";
import { expertEarningsHref, payoutHref } from "./user-360-links";
import { useUser360Section } from "./useUser360Section";

// Settlement is INR-only, so an expert's earnings are too.
const EARNINGS_CURRENCY = "INR";

const STRIKE_CAUSE: Record<
  NonNullable<User360Expert["strikes"]>["recent"][number]["cause"],
  string
> = {
  EXPERT_CANCEL: "Cancelled a confirmed booking",
  EXPERT_NO_SHOW: "Did not join a session",
  EXPERT_SHORT_NOTICE_DROP: "Dropped a session at short notice",
  EXPERT_REPEAT_DROP: "Dropped more than two sessions of one plan",
};

const nothing = (words: string) => (
  <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">{words}</p>
);

/** A part's content, or its failure line when its read came back null. */
function partOrFailure<T>(
  value: T | null,
  onRetry: () => void,
  render: (value: T) => ReactNode,
): ReactNode {
  if (value !== null) return render(value);
  return (
    <p className="px-4 py-3 text-sm text-destructive sm:px-5">
      This section could not load.{" "}
      <button type="button" className="underline" onClick={onRetry}>
        Retry
      </button>
    </p>
  );
}

function Strikes({
  strikes,
}: Readonly<{ strikes: NonNullable<User360Expert["strikes"]> }>) {
  const noun = strikes.count === 1 ? "strike" : "strikes";
  return (
    <div className="space-y-3 px-4 py-3 text-sm sm:px-5">
      <p>
        {strikes.count} {noun} in the last {strikes.windowDays} days
        {strikes.count >= strikes.reviewAt ? ", needs review" : ""}
      </p>
      {strikes.recent.length > 0 && (
        <ul className="divide-y divide-border">
          {strikes.recent.map((strike) => (
            <li
              key={`${strike.at}:${strike.cause}:${strike.sessionAt ?? ""}`}
              className="py-2"
            >
              <span className="block">
                {STRIKE_CAUSE[strike.cause]}
                {strike.planTitle ? ` · ${strike.planTitle}` : ""}
              </span>
              <span className="block text-[13px] text-muted-foreground">
                <OperatorTime value={strike.at} />
                {strike.sessionAt && (
                  <>
                    {" · session "}
                    <OperatorTime value={strike.sessionAt} />
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const strikesBody = (strikes: NonNullable<User360Expert["strikes"]>) => (
  <Strikes strikes={strikes} />
);

/**
 * An expert's money and standing: what needs an operator, earnings, the last
 * five payouts, applications and collaborations, with reliability and PAN
 * beside them. A part that failed to load says so beside the rest.
 */
export function ExpertTab({
  userId,
  name,
  verification,
}: Readonly<{
  userId: string;
  name: string;
  verification: ExpertVerificationStatus;
}>) {
  const { basePath, can } = useBackofficeCapability();
  const view = usePaymentView();
  const expert = useUser360Section(userId, "expert", {
    headers: paymentViewHeaders(view),
  });
  const retry = () => void expert.refetch();

  if (expert.isPending) {
    return (
      <Panel>
        <RowsLoading />
      </Panel>
    );
  }
  if (expert.isError) return <ErrorState onRetry={retry} />;

  const data = expert.data;
  const canOpenPayouts = can("payouts.read");
  const canOpenApplications = can("users.verify");
  const canPay = can("payouts.manage");
  return (
    <RecordLayout
      side={
        <>
          <Panel title="How reliable">
            {partOrFailure(data.strikes, retry, strikesBody)}
          </Panel>
          {data.panFailed && (
            <Panel title="Tax">{partOrFailure(null, retry, () => null)}</Panel>
          )}
          {data.pan && (
            <ExpertPanSection
              userId={userId}
              pan={data.pan}
              canDecide={canPay}
              onDone={retry}
            />
          )}
        </>
      }
    >
      <Panel
        title="Their money"
        action={
          canPay ? (
            <PanelLink
              href={forCase(
                expertEarningsHref(basePath, data.expertProfileId),
                view.caseId,
              )}
            >
              Open earnings
            </PanelLink>
          ) : undefined
        }
      >
        <PanelRows>
          {data.payoutsFrozen === null && (
            <ListRow
              title="Whether their payouts are frozen could not be checked"
              actions={
                <Button variant="outline" className="min-h-10" onClick={retry}>
                  Try again
                </Button>
              }
            />
          )}
          {data.payoutsFrozen && (
            <FrozenPayouts
              expertProfileId={data.expertProfileId}
              name={name}
              canLift={canPay}
              onDone={retry}
            />
          )}
          {canOpenPayouts && (
            <ExpertDebtRow
              expertProfileId={data.expertProfileId}
              name={name}
              canChange={canPay}
            />
          )}
        </PanelRows>
        {partOrFailure(data.earnings, retry, (earnings) => (
          <Lines
            items={[
              [
                "Waiting to be paid",
                formatCurrencyAmount(earnings.pendingPaise, EARNINGS_CURRENCY),
                "Earned and not yet paid out",
              ],
              [
                "Paid so far",
                formatCurrencyAmount(earnings.paidPaise, EARNINGS_CURRENCY),
              ],
            ]}
          />
        ))}
      </Panel>

      <Panel title="Last payouts">
        {partOrFailure(data.payouts, retry, (payouts) =>
          payouts.length === 0 ? (
            nothing("No payouts.")
          ) : (
            <PanelRows>
              {payouts.map((payout) => (
                <ListRow
                  key={payout.id}
                  href={
                    canOpenPayouts
                      ? forCase(payoutHref(basePath, payout.id), view.caseId)
                      : undefined
                  }
                  title={formatCurrencyAmount(
                    payout.amountPaise,
                    payout.currency,
                  )}
                  detail={
                    <>
                      Created <OperatorTime value={payout.createdAt} /> · sent{" "}
                      <OperatorTime
                        value={payout.processedAt}
                        fallback="not yet"
                      />
                    </>
                  }
                  meta={<StatusBadge {...payoutStatusBadge(payout.status)} />}
                />
              ))}
            </PanelRows>
          ),
        )}
      </Panel>

      <Panel
        title="Applications"
        action={<StatusBadge {...expertVerificationStatus(verification)} />}
      >
        {partOrFailure(data.verifications, retry, (verifications) =>
          verifications.length === 0 ? (
            nothing("No verification submitted.")
          ) : (
            <PanelRows>
              {verifications.map((v) => (
                <ListRow
                  key={v.id}
                  href={
                    canOpenApplications
                      ? `${basePath}/verification/${v.id}`
                      : undefined
                  }
                  title={getVerificationStatusBadge(v.status).label}
                  detail={
                    <>
                      {v.documents}{" "}
                      {v.documents === 1 ? "document" : "documents"} · sent{" "}
                      <OperatorTime value={v.submittedAt} kind="date" /> ·
                      reviewed{" "}
                      <OperatorTime
                        value={v.reviewedAt}
                        kind="date"
                        fallback="not yet"
                      />
                    </>
                  }
                />
              ))}
            </PanelRows>
          ),
        )}
      </Panel>

      <Panel title="Collaborations">
        {partOrFailure(data.collaborations, retry, (collaborations) =>
          collaborations.length === 0 ? (
            nothing("No collaborations.")
          ) : (
            <PanelRows>
              {collaborations.map((c) => (
                <ListRow
                  key={c.id}
                  title={c.planTitle}
                  detail={
                    <>
                      <span className="block">
                        {c.planType === "webinar" ? "Webinar" : "Class"}
                        {c.organizationName
                          ? ` · ${c.organizationName}`
                          : ""} · {c.roleLabel} · {c.sharePercent}% share
                      </span>
                      <span className="block">
                        Accepted{" "}
                        <OperatorTime value={c.acceptedAt} kind="date" />
                        {c.endedAt && (
                          <>
                            {" · ended "}
                            <OperatorTime
                              value={c.endedAt}
                              kind="date"
                            /> by{" "}
                            {c.endedBy
                              ? formatPerson({ ...c.endedBy, id: null }).primary
                              : "the platform"}
                          </>
                        )}
                      </span>
                    </>
                  }
                  meta={<StatusBadge {...COLLABORATION_STATUS[c.status]} />}
                />
              ))}
            </PanelRows>
          ),
        )}
      </Panel>
    </RecordLayout>
  );
}
