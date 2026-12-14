"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  KeyValueList,
  Section,
  type KeyValueItem,
} from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { User360 } from "@/lib/backoffice/user-360";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  casesListHref,
  upcomingBookingsHref,
  type User360Person,
} from "./user-360-links";

const LINK =
  "font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A count that opens the list it counts, for a viewer who may open that list. */
function CountLink({
  count,
  href,
}: Readonly<{ count: number; href: string | null }>) {
  if (!href) return <span className="tabular-nums">{count}</span>;
  return (
    <Link href={href} className={`${LINK} tabular-nums`}>
      {count}
    </Link>
  );
}

function LastPayment({
  payment,
  href,
}: Readonly<{
  payment: NonNullable<User360["overview"]["lastPayment"]>;
  href: string | null;
}>) {
  const amount = formatCurrencyAmount(
    Number(payment.amountPaise),
    payment.currency,
  );
  return (
    <span className="flex flex-wrap items-center gap-2">
      {href ? (
        <Link href={href} className={LINK}>
          {amount}
        </Link>
      ) : (
        amount
      )}
      <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} size="sm" />
      <OperatorTime
        value={payment.createdAt}
        className="text-muted-foreground"
      />
    </span>
  );
}

function profileFacts(profile: User360["profile"]): KeyValueItem[] {
  const facts: KeyValueItem[] = [];
  if (profile.banned && profile.banReason) {
    facts.push({ label: "Ban reason", value: profile.banReason });
  }
  facts.push(
    {
      label: "Onboarding",
      value: profile.onboardingCompleted ? "Complete" : "Not finished",
    },
    {
      label: "Location",
      value:
        [profile.city, profile.country].filter(Boolean).join(", ") ||
        "Not given",
    },
    {
      label: "Organizations",
      value:
        profile.orgMemberships.length === 0
          ? "None"
          : profile.orgMemberships
              .map(
                (m) =>
                  `${m.organization.name} (${humanizeEnum(m.role)}, ${humanizeEnum(m.status)})`,
              )
              .join("; "),
    },
  );
  if (profile.staffProfile) {
    facts.push({
      label: "Staff role",
      value:
        [profile.staffProfile.position, profile.staffProfile.department]
          .filter(Boolean)
          .join(", ") || "Not set",
    });
  }
  return facts;
}

/** What is open for the person now, their last payment, and the profile facts the header leaves out. */
export function OverviewTab({
  data,
  person,
}: Readonly<{ data: User360; person: User360Person }>) {
  const { basePath, can } = useBackofficeCapability();
  const { overview, profile } = data;
  const canOpenCases = can("tickets.manage");
  const canOpenBookings = can("appointments.manage");
  const canOpenPayments = can("payments.read");

  let lastPayment: ReactNode = "None";
  if (overview.lastPayment) {
    lastPayment = (
      <LastPayment
        payment={overview.lastPayment}
        href={
          canOpenPayments
            ? `${basePath}/payments/${overview.lastPayment.id}`
            : null
        }
      />
    );
  }

  return (
    <div className="space-y-6">
      <Section title="Now" variant="card">
        <KeyValueList
          items={[
            {
              label: "Open cases",
              value: (
                <CountLink
                  count={overview.openCases}
                  href={canOpenCases ? casesListHref(basePath, person) : null}
                />
              ),
            },
            {
              label: "Upcoming bookings",
              value: (
                <CountLink
                  count={overview.upcomingBookings}
                  href={
                    canOpenBookings
                      ? upcomingBookingsHref(basePath, person)
                      : null
                  }
                />
              ),
            },
            { label: "Last payment", value: lastPayment },
          ]}
        />
      </Section>
      <Section title="Profile" variant="card">
        <KeyValueList items={profileFacts(profile)} />
      </Section>
    </div>
  );
}
