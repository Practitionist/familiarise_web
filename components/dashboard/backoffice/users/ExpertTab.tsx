"use client";

import type { ExpertVerificationStatus } from "@prisma/client";
import Link from "next/link";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { User360Expert } from "@/lib/backoffice/user-360-schemas";
import { expertVerificationStatus } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  COLLABORATION_COLUMNS,
  PAYOUT_COLUMNS,
  VERIFICATION_COLUMNS,
} from "./expert-tables";
import { ExpertPanSection } from "./ExpertPanSection";
import { SectionTable } from "./SectionTable";
import { expertEarningsHref, payoutHref } from "./user-360-links";
import { useUser360Section } from "./useUser360Section";

// Settlement is INR-only, so an expert's earnings are too.
const EARNINGS_CURRENCY = "INR";

const STRIKE_CAUSE: Record<
  NonNullable<User360Expert["strikes"]>["recent"][number]["cause"],
  string
> = {
  EXPERT_CANCEL: "Cancelled a confirmed booking",
  CONSULTANT_NO_SHOW: "Did not join a session",
  EXPERT_SHORT_NOTICE_DROP: "Dropped a session at short notice",
};

/** A part of the tab whose read failed, beside the parts that loaded. */
function PartFailed({ onRetry }: Readonly<{ onRetry: () => void }>) {
  return (
    <p className="text-sm text-destructive">
      This section could not load.{" "}
      <button type="button" className="underline" onClick={onRetry}>
        Retry
      </button>
    </p>
  );
}

/** A part's content, or its failure line when its read came back null. */
function partOrFailure<T>(
  value: T | null,
  onRetry: () => void,
  render: (value: T) => ReactNode,
): ReactNode {
  return value === null ? <PartFailed onRetry={onRetry} /> : render(value);
}

function Strikes({
  strikes,
}: Readonly<{ strikes: NonNullable<User360Expert["strikes"]> }>) {
  const noun = strikes.count === 1 ? "strike" : "strikes";
  return (
    <div className="space-y-3 text-sm">
      <p>
        {strikes.count} {noun} in the last {strikes.windowDays} days
        {strikes.count >= strikes.reviewAt ? ", needs review" : ""}
      </p>
      {strikes.recent.length > 0 && (
        <ul className="divide-y divide-border">
          {strikes.recent.map((strike) => (
            <li
              key={`${strike.at}:${strike.cause}:${strike.sessionAt ?? ""}`}
              className="flex flex-wrap items-baseline justify-between gap-2 py-2"
            >
              <span>
                {STRIKE_CAUSE[strike.cause]}
                {strike.planTitle ? ` · ${strike.planTitle}` : ""}
                {strike.sessionAt && (
                  <>
                    {" · session "}
                    <OperatorTime value={strike.sessionAt} />
                  </>
                )}
              </span>
              <OperatorTime
                value={strike.at}
                className="text-muted-foreground"
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * An expert's money and standing: earnings, the last five payouts, the
 * verification state and applications, the PAN, reliability strikes and
 * collaborations. A part that failed to load says so beside the rest.
 */
export function ExpertTab({
  userId,
  verification,
}: Readonly<{ userId: string; verification: ExpertVerificationStatus }>) {
  const { basePath, can } = useBackofficeCapability();
  const expert = useUser360Section(userId, "expert");
  const retry = () => void expert.refetch();

  if (expert.isPending) {
    return (
      <output aria-busy="true" className="block space-y-4">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </output>
    );
  }
  if (expert.isError) return <ErrorState onRetry={retry} />;

  const data = expert.data;
  const canOpenPayouts = can("payouts.read");
  const canOpenApplications = can("users.verify");
  const part = <T,>(value: T | null, render: (value: T) => ReactNode) =>
    partOrFailure(value, retry, render);

  return (
    <div className="space-y-6">
      <Section
        title="Earnings"
        variant="card"
        actions={
          can("payouts.manage") ? (
            <Button size="sm" variant="outline" asChild>
              <Link href={expertEarningsHref(basePath, data.expertProfileId)}>
                Open earnings
              </Link>
            </Button>
          ) : undefined
        }
      >
        {part(data.earnings, (earnings) => (
          <KeyValueList
            items={[
              {
                label: "Pending",
                value: formatCurrencyAmount(
                  earnings.pendingPaise,
                  EARNINGS_CURRENCY,
                ),
                hint: "Earned and not yet paid out",
              },
              {
                label: "Paid",
                value: formatCurrencyAmount(
                  earnings.paidPaise,
                  EARNINGS_CURRENCY,
                ),
              },
            ]}
          />
        ))}
      </Section>

      <Section title="Payouts" description="The last five.">
        {part(data.payouts, (payouts) => (
          <SectionTable
            columns={PAYOUT_COLUMNS}
            rows={payouts}
            getRowId={(p) => p.id}
            getRowHref={
              canOpenPayouts ? (p) => payoutHref(basePath, p.id) : undefined
            }
            isLoading={false}
            isError={false}
            onRetry={retry}
            emptyTitle="No payouts"
          />
        ))}
      </Section>

      <Section
        title="Verification"
        actions={<StatusBadge {...expertVerificationStatus(verification)} />}
      >
        {part(data.verifications, (verifications) => (
          <SectionTable
            columns={VERIFICATION_COLUMNS}
            rows={verifications}
            getRowId={(v) => v.id}
            getRowHref={
              canOpenApplications
                ? (v) => `${basePath}/verification/${v.id}`
                : undefined
            }
            isLoading={false}
            isError={false}
            onRetry={retry}
            emptyTitle="No verification submitted"
          />
        ))}
      </Section>

      {data.panFailed && (
        <Section title="PAN" variant="card">
          <PartFailed onRetry={retry} />
        </Section>
      )}
      {data.pan && (
        <ExpertPanSection
          userId={userId}
          pan={data.pan}
          canDecide={can("payouts.manage")}
          onDone={retry}
        />
      )}

      <Section title="Reliability" variant="card">
        {part(data.strikes, (strikes) => (
          <Strikes strikes={strikes} />
        ))}
      </Section>

      <Section title="Collaborations">
        {part(data.collaborations, (collaborations) => (
          <SectionTable
            columns={COLLABORATION_COLUMNS}
            rows={collaborations}
            getRowId={(c) => c.id}
            isLoading={false}
            isError={false}
            onRetry={retry}
            emptyTitle="No collaborations"
          />
        ))}
      </Section>
    </div>
  );
}
