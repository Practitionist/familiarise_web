/**
 * My pay: what an expert member earns through this organisation, the split that
 * applies to them and where it is paid. Read-only but for their own exit; the
 * arrangement is changed on operator pages.
 */
import Link from "next/link";
import { redirect } from "next/navigation";

import { EmptyState } from "@/components/dashboard/EmptyState";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { getMyArrangementData } from "@/lib/data/org-member-arrangement";
import { AWAITING_ORG_LABEL } from "@/lib/dashboard/hold-copy";
import { deliversForOrg } from "@/lib/dashboard/nav/organization";
import { longDay, rupees } from "@/lib/dashboard/org-commerce/days";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { COVERED_PLAN_TYPE_LABEL } from "@/lib/labels/org-labels";
import { payoutSettingsHref } from "@/lib/payments/payouts/payout-requirements";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";

import { LeaveOrganization } from "../LeaveOrganization";
import { OrgScopedEarnings } from "./OrgScopedEarnings";

const STATUS: Record<string, [string, Tone]> = {
  READY: ["Ready", "info"],
  HELD: ["On hold", "warning"],
  PENDING: ["Refund window", "caution"],
  PENDING_TRUST: [AWAITING_ORG_LABEL, "caution"],
  BATCHED: ["Processing payout", "info"],
  PAID: ["Paid", "success"],
  REFUNDED: ["Refunded", "neutral"],
};

const percent = (bps: number) =>
  `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`;

/** What ₹1,000 becomes: one basis point of it is ten paise. */
const ofThousand = (bps: number) => rupees(Math.round(bps * 10));

const SOURCE: Record<
  "yours" | "orgDefault" | "platformDefault",
  (org: string) => string
> = {
  yours: (org) => `${org} set this share for you.`,
  orgDefault: (org) => `The usual share for sessions given through ${org}.`,
  platformDefault: (org) =>
    `${org} hasn’t set a share, so Familiarise’s usual one applies.`,
};

type Arrangement = Awaited<ReturnType<typeof getMyArrangementData>>;
type ScopedCard = Arrangement["scopedRateCards"][number];

function scopedLabel(card: ScopedCard): string {
  const type = card.planType ? COVERED_PLAN_TYPE_LABEL[card.planType] : "";
  const planSpecific =
    card.scope === "plan" ||
    (card.scope === "contract" && card.planSpecific === true);
  let plans = "";
  if (planSpecific) plans = `${type} plan: ${card.planTitle ?? "one plan"}`;
  else if (type) plans = `All ${type.toLowerCase()} plans`;
  if (card.scope !== "contract") return plans;
  const contract = `Contract from ${longDay(new Date(card.contractEffectiveFrom).toISOString())}`;
  return plans ? `${contract}, ${plans}` : contract;
}

function titleOf(
  appointment: Arrangement["earnings"][number]["payment"]["appointment"],
): string {
  return (
    appointment?.consultation?.consultationPlan.title ??
    appointment?.mentorship?.mentorshipPlan.title ??
    appointment?.webinar?.webinarPlan.title ??
    appointment?.class?.classPlan.title ??
    (humanizeEnum(appointment?.appointmentType) || "Session")
  );
}

export default async function MyPayPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  // Same predicate as the menu item: the viewer delivers for the organisation.
  if (access.error || !deliversForOrg(access.member)) {
    redirect(`/dashboard/organization/${orgId}/home`);
  }
  const { org, member } = access;
  const header = (
    <DashboardHeader
      title="My pay"
      description={`What you earn from sessions at ${org.name}.`}
    />
  );
  const leave = (
    <LeaveOrganization
      orgId={org.id}
      name={org.name}
      note="Finish or cancel your sessions here before you leave."
      effect="You lose access today. Money already earned is still paid to you."
    />
  );
  if (!org.canHost) {
    return (
      <>
        {header}
        <DashboardContent>
          <Panel>
            <EmptyState
              className="px-5"
              title="No hosted sessions here"
              description={`${org.name} pays for sessions but doesn’t host its own, so there is nothing to show. Sessions you give are in Appointments.`}
              action={
                <Link
                  href={`/dashboard/organization/${orgId}/appointments`}
                  className="text-sm font-medium underline underline-offset-4"
                >
                  Open Appointments
                </Link>
              }
            />
          </Panel>
          {leave}
        </DashboardContent>
      </>
    );
  }

  const { rateCard, scopedRateCards, payoutAccount, earnings } =
    await getMyArrangementData({
      orgId,
      payoutRecipient: member.payoutRecipient,
      expertProfileId: member.expertProfileId,
      rateCardOverrideId: member.rateCardOverrideId,
    });
  const toSelf = member.payoutRecipient === "SELF";

  return (
    <>
      {header}
      <DashboardContent>
        {member.expertProfileId ? (
          <OrgScopedEarnings orgId={orgId} />
        ) : (
          <p className="text-sm text-muted-foreground">
            You don’t have an expert profile yet. Set one up on your own
            dashboard, and sessions you give here will show on this page.
          </p>
        )}

        <Panel title="How your pay works" padded>
          <KeyValueList
            items={[
              {
                label: "Your share",
                value: `${percent(rateCard.expertBps)} of each session`,
                hint: `On a ₹1,000 session: Familiarise ${ofThousand(rateCard.platformBps)}, ${org.name} ${ofThousand(rateCard.orgBps)}, you ${ofThousand(rateCard.expertBps)}. ${SOURCE[rateCard.source](org.name)}${
                  rateCard.effectiveFrom
                    ? ` Since ${longDay(new Date(rateCard.effectiveFrom).toISOString())}.`
                    : ""
                }`,
              },
              {
                label: "Paid to",
                value: toSelf ? (
                  "Your own bank account"
                ) : (
                  <>
                    {org.name}, which pays you itself
                    {payoutAccount &&
                      `. Its account: ${payoutAccount.bankName} ending ${payoutAccount.accountNumberLast4}`}
                  </>
                ),
                hint:
                  toSelf && member.expertProfileId ? (
                    <Link
                      href={payoutSettingsHref(member.expertProfileId)}
                      className="inline-flex min-h-10 items-center underline underline-offset-4"
                    >
                      Manage it in your settings
                    </Link>
                  ) : undefined,
              },
              {
                label: "Co-hosting elsewhere",
                value: "Paid to you",
                hint: `Your share of a webinar or class that ${org.name} doesn’t own is yours. ${org.name} takes no part of it.`,
              },
              ...scopedRateCards.map((card) => ({
                label: scopedLabel(card),
                value: `${percent(card.expertBps)} to you`,
                hint: `Familiarise ${percent(card.platformBps)}, ${org.name} ${percent(card.orgBps)}`,
              })),
            ]}
          />
        </Panel>

        <Panel
          title="Sessions"
          count={earnings.length > 0 ? earnings.length : undefined}
        >
          {earnings.length === 0 ? (
            <EmptyState
              className="px-5"
              title="Nothing earned yet"
              description="Your share shows here after your first paid session."
            />
          ) : (
            <PanelRows>
              {earnings.map((e) => {
                const appointment = e.payment.appointment;
                const [label, tone] = STATUS[e.status] ?? [
                  humanizeEnum(e.status),
                  "neutral",
                ];
                return (
                  <PanelRow
                    key={e.id}
                    title={titleOf(appointment)}
                    detail={`${longDay(new Date(e.payment.createdAt).toISOString())} · ${
                      appointment?.organizationId === orgId
                        ? `booked through ${org.name}`
                        : "booked with you directly"
                    } · session price ${rupees(e.grossAmountPaise)}`}
                    status={
                      <span className="flex items-center gap-3">
                        <span className="text-sm font-semibold tabular-nums">
                          {rupees(e.expertSharePaise)}
                        </span>
                        <StatusBadge label={label} tone={tone} size="sm" />
                      </span>
                    }
                  />
                );
              })}
            </PanelRows>
          )}
          {earnings.length === 20 && (
            <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
              The latest 20 are shown.
              {member.expertProfileId && (
                <>
                  {" "}
                  <Link
                    href={`/dashboard/expert/${member.expertProfileId}/earnings`}
                    className="underline underline-offset-4"
                  >
                    See all your earnings
                  </Link>
                </>
              )}
            </p>
          )}
        </Panel>
        {!ENABLE_LIVE_PAYOUTS && earnings.length > 0 && (
          <p className="text-sm text-muted-foreground">
            Payouts aren’t switched on for Familiarise yet. What you have earned
            is recorded here and is paid once they are.
          </p>
        )}
        {!toSelf && earnings.length > 0 && (
          <p className="text-sm text-muted-foreground">
            The amounts are your share. {org.name} receives it and pays you, so
            ask them when.
          </p>
        )}
        {leave}
      </DashboardContent>
    </>
  );
}
